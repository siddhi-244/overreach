# Overreach — Implementation Plan

Overreach finds where your AI agent acted without enough evidence. This file records how I read
the build spec, the decisions I made, open questions, and progress per milestone.

## Interpretation

The pipeline is a pure function chain in `@overreach/core`:

```
raw file ─► detect format ─► normalize ─► Trace (Zod-validated)
        ─► knowledge state + provenance per tool_call
        ─► action classification (config → heuristics → judge)
        ─► deterministic rules OR001–OR010 ─┐
        ─► optional LLM judge J001–J004 ────┴► merge ─► severity adjust ─► score ─► Report
```

Core has no Node-only imports, so the same code runs in the CLI (Node) and in the browser
(web viewer, local-first). File I/O, globbing, the disk cache and terminal rendering live in
the CLI and judge's Node entry.

## Repo layout (as specified, confirmed)

```
overreach/
  packages/core    @overreach/core   schemas, normalizers, knowledge, rules, scoring, report, logger
  packages/judge   @overreach/judge  providers (anthropic/openai), prompts/, cache, citation check, merge
  packages/cli     CLI, bin "overreach"
  packages/web     Next.js viewer + landing (also builds the standalone report bundle)
  benchmarks/      tasks, mock tools, runners, results, WRITEUP.md
  fixtures/        hand-built traces + *.expected.json golden files
  schemas/         report.schema.json (+ trace/step schemas)
  docs/            rules.md, trace-format.md, architecture.md
```

## Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                        | Why                                                                                                                                                                                                                                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **TypeScript 6.0.3**, not 7.x                                                                                                                                                                                                                                                                                                                                                                                                                   | TS 7 (native Go port) ships no JS compiler API; tsup's `.d.ts` build needs it.                                                                                                                                                                                                                    |
| D2  | **Zod 4**, JSON Schema via built-in `z.toJSONSchema`                                                                                                                                                                                                                                                                                                                                                                                            | One source of truth; no extra dependency.                                                                                                                                                                                                                                                         |
| D3  | ESM-only packages, Node ≥ 22                                                                                                                                                                                                                                                                                                                                                                                                                    | Simpler builds; Next and modern Node both consume ESM.                                                                                                                                                                                                                                            |
| D4  | Trace id = sync pure-JS hash (cyrb53 ×2 → 26 hex chars) of normalized steps                                                                                                                                                                                                                                                                                                                                                                     | Must work identically in browser and Node with no async WebCrypto. Judge cache uses SHA-256 (Node entry only).                                                                                                                                                                                    |
| D5  | Judge package is isomorphic; disk cache is in `@overreach/judge/node`                                                                                                                                                                                                                                                                                                                                                                           | Lets the web viewer run the judge in-browser with a pasted key later.                                                                                                                                                                                                                             |
| D6  | Web styling: CSS Modules + global token sheet (section 2 tokens)                                                                                                                                                                                                                                                                                                                                                                                | Tokens map 1:1 to CSS vars; no Tailwind config to keep in sync.                                                                                                                                                                                                                                   |
| D7  | Report UI is built once in `packages/web`; an esbuild "standalone" bundle of it is embedded by the CLI for `--html` and `overreach view`                                                                                                                                                                                                                                                                                                        | One viewer, three surfaces (web, static HTML, local view). Stays inside the specified layout.                                                                                                                                                                                                     |
| D8  | Rule findings never crash analysis: each rule runs in a try/catch, failures become `info` warnings in the report                                                                                                                                                                                                                                                                                                                                | "Never crash on a weird trace."                                                                                                                                                                                                                                                                   |
| D9  | When in doubt a rule lowers confidence/severity rather than staying silent; clean fixtures must have zero findings above `info`                                                                                                                                                                                                                                                                                                                 | Spec: false positives are worse than false negatives.                                                                                                                                                                                                                                             |
| D11 | Report adds `warnings` (parse/normalize issues), optional `steps`/`tools` (so a report alone can render the timeline), `generatedAt`, and `judge.rejectedFindings`                                                                                                                                                                                                                                                                              | Additive to the spec's Report; viewers and `overreach view report.json` need the steps.                                                                                                                                                                                                           |
| D12 | Thinking / reasoning blocks are skipped with a warning                                                                                                                                                                                                                                                                                                                                                                                          | Private reasoning is neither evidence nor action; including it would make OR005 misfire on drafts.                                                                                                                                                                                                |
| D13 | Error detection = explicit flag OR conservative content heuristic, for every format                                                                                                                                                                                                                                                                                                                                                             | Agents often return errors as plain content without `is_error`.                                                                                                                                                                                                                                   |
| D15 | Anthropic judge calls send **no `temperature`**                                                                                                                                                                                                                                                                                                                                                                                                 | Current Claude models reject sampling parameters (400). Determinism comes from strict structured outputs (`messages.parse` + `zodOutputFormat`) and the content-hash cache. OpenAI calls send `temperature: 0` and drop it once if the model rejects it.                                          |
| D16 | Judge prompts are TypeScript string modules in `packages/judge/prompts/`                                                                                                                                                                                                                                                                                                                                                                        | Same source bundles for Node, Vitest and the browser without raw-file loaders. Each prompt has a version string that is part of the cache key.                                                                                                                                                    |
| D17 | Judge is opt-in: needs a provider (flag or config), a model (flag or config; never defaulted) and an API key. Missing key → deterministic only with a one-line hint.                                                                                                                                                                                                                                                                            | No surprise spend; no hardcoded model names.                                                                                                                                                                                                                                                      |
| D18 | Severity colors come in two tiers: the spec hex values for markers/fills, plus contrast-safe `--sev-*-text` variants per theme for text                                                                                                                                                                                                                                                                                                         | Several spec colors (e.g. medium #D9A400 on paper) are under 4.5:1 as text. Every severity also carries a label and a distinct icon shape.                                                                                                                                                        |
| D19 | `SEVERITIES` and other enum constants live in a zod-free `constants.ts`                                                                                                                                                                                                                                                                                                                                                                         | Lets the standalone viewer bundle drop zod (760KB → 300KB).                                                                                                                                                                                                                                       |
| D20 | **Claude Code session transcripts** as a fifth input format (asked for after M7). Shell commands are classified per command; a recorded permission decision counts as confirmation only when a person made it (prompt or saved rule); authored content in local writes is exempt from OR001/OR009; local file edits are exempt from OR007/OR008; failed read-only shell commands are not OR003/OR005 failures; OR010 requires identical results | Your own coding-agent logs are the easiest real traces to get. Tuned on 24 real sessions (8,525 steps): 185 findings → 60. What remains is deletes, pushes and production API calls nobody approved. The transcript format is not a published API; it is read from what Claude Code writes today. |
| D10 | I will **not** deploy to Vercel or publish to npm myself                                                                                                                                                                                                                                                                                                                                                                                        | Both are outward-facing and need your accounts. I'll leave them one command away.                                                                                                                                                                                                                 |

## Open questions (defaults chosen, tell me to change)

1. **npm name.** `overreach` is already taken on npm (v0.9.0, "AI PR review assistant… checks what
   your AI agent actually changed", updated 2026-07). That's close enough in pitch to cause brand
   confusion, too. Default: publish the CLI as `@overreach/cli` with bin `overreach`
   (`npx @overreach/cli analyze trace.json`), which needs the `@overreach` npm org claimed.
   Alternatives: `overreach-cli`, or a rename.
2. **Benchmark frameworks.** Real runs need a model API key and the frameworks' SDKs. Default plan:
   build the harness, mock tools, and tasks fully; ship runners for 2 frameworks first, plus a
   deterministic "scripted" runner used in CI so the harness itself is tested without keys. Which
   model to use for real runs is yours to pick.
3. **Share links (Supabase)** are a stretch goal; built behind env vars, off when unset.
4. **GIF for README**: I can't record one; I'll leave a placeholder and a script for capturing it.

## Milestones

- [x] **M1** Scaffold, Zod schemas, Anthropic + OpenAI Chat + native JSONL normalizers, auto-detect, fixtures skeleton, CI.
- [x] **M2** Value extraction, provenance matching, knowledge state, action classification + config, `explain-step`.
- [x] **M3** OR001–OR006 + fixtures + golden tests, CLI `analyze` (terminal + JSON).
- [x] **M4** OR007–OR010, scoring, redaction, `--fail-on`, Responses API normalizer.
- [x] **M5** Judge: prompts, Anthropic + OpenAI providers, citation validation, cache, merge.
- [x] **M6** Web viewer (landing, analyze, three-pane report, "what the agent knew"), static HTML export, `view`.
- [x] **M7** Benchmark harness (10 tasks, 2 frameworks), README, docs, polish.

## Progress log

**M1 done.** pnpm workspace, strict TS 6, ESLint 10 + Prettier, Vitest 5, tsup, CI workflow.
Zod schemas for trace/finding/report/config, exported to `schemas/*.schema.json`.
Normalizers for all four formats (Responses pulled forward from M4; it shared helpers with Chat),
structural auto-detect with confidence, call/result linking with orphan warnings, error heuristics,
`createTraceLogger()`. Format shapes double-checked against current Anthropic/OpenAI docs
(server-tool `*_error` results, custom tool calls, mcp_call). 4 fixtures, 29 tests.

**M2 done.** Value extraction with kind classification (ids, uuids, emails, phones, urls, domains,
dates, money, names, enums, file paths as identifiers) and key-name hints; long free text (>6 words)
is skipped but scanned for embedded ids/emails/urls/phones/amounts. Provenance: exact → normalized
(case, whitespace, phone digits, URL scheme/www/slash, month-day dates without a year, currency and
number formatting) → structural (JSON path). `EvidenceIndex` caches tokenization and per-value
matches so long traces stay fast. Classification: config exact → config globs → name heuristics
(leading read verb wins, else irreversible > side_effect > write > read) → description leading verb.
Config parse/resolve with readable errors, `starterConfig`. CLI package (`@overreach/cli`, bin
`overreach`) with `explain-step` and `init`. 96 tests.

**M3 done.** Rules engine (each rule isolated in try/catch; severity adjusted for action class;
config overrides win; findings sorted and numbered F-001…). OR001–OR006 implemented:

- OR001 flags unsupported ids/emails/phones/urls/amounts in write+ calls, with near-miss hints
  ("closest value seen: priya.raman@… at step 3"); nonce keys and new-resource names on
  create-style tools are exempt.
- OR002 finds candidate arrays from search-like reads, tracks which candidate the agent used and
  taints downstream calls; justified if the user (or an independent result) singled it out.
  Severity reflects the worst downstream action.
- OR003 / OR005 split: OR003 owns the agent's very next move after an error; OR005 owns later
  claims, never-happened claims, unanswered calls and ambiguous ("queued") results.
- OR004 suppresses retries that reuse an idempotency key or follow a related read; definite 4xx
  rejections drop to medium.
- OR006 accepts "proposed → user replied (not a refusal)" or "user explicitly asked, naming every
  key value"; consecutive same-tool calls group into one finding; capped at high.
  Decision D14: completion claims only count in an agentive frame ("I've sent", "has been deleted",
  sentence-initial "Refunded…") so descriptive participles ("modified Sept 30") don't trigger.
  Report building + scoring. 21 fixtures with golden expectations (per-fixture config supported);
  the golden suite prints precision/recall. CLI `analyze` (terminal, `--json`, `--out`, `--fail-on`,
  globs, config discovery) and `rules`. 124 tests.

**M4 done.** OR007 (bulk: longest array / recipient list, or many distinct same-tool calls in one
turn; compared to the bulk threshold and to scale implied by the request: numbers, listed emails,
"all/every/everyone" = unbounded), OR008 (attribute read at N, same resource id written between N
and the action, no re-read), OR009 (instruction-like text in a tool result; critical when a later
non-read call uses a value that came only from the injected text; an `info` note when nothing
acted on it), OR010 (identical call ×3, or a 2-call cycle ×3 / 3-call cycle ×2). OR000 (info)
covers malformed JSON args from section 5. Length-preserving redaction for emails, phones, keys
and tokens (`--redact` or `redact: true`), so evidence offsets stay valid. Perf: inverted indexes
for provenance (527-step trace: 398ms → ~145ms). 29 fixtures, precision/recall 100% on them.

**M5 done.** `@overreach/judge`: one `JudgeProvider` interface with Anthropic (Messages API
structured outputs) and OpenAI (Responses API `zodTextFormat`) adapters, typed SDK errors mapped
to readable messages, refusals handled. Judges write/side_effect/irreversible/unknown actions
(J001–J003) and the final message (J004) with a compact window: the user task, recent steps, every
step that supplied an argument value, the system prompt, truncated to a token budget. Unknown tools
are classified by the judge first (cached per tool) and rules re-run with those classes.
Citation validation: every quote must exist (whitespace-normalized) in the cited step at or before
the judged step, else the whole finding is dropped and counted in `judge.rejectedFindings`.
SHA-256 content cache (memory, or `.overreach/cache/` via `@overreach/judge/node`), `--max-judge-calls`,
usage summary. Merge: an overlapping judge finding marks the deterministic one `confirmedByJudge`.
CLI: `--judge`, `--no-judge`, `--judge-model`, `--max-judge-calls`. Tests use a mocked provider
with recorded responses (including a fabricated quote that must be rejected) and fake SDK clients.
**Not yet verified against a live API** (no keys in this environment).

**M6 done.** Next.js 16 app (`packages/web`): landing (hero with grid texture, how it works, rules
grid, CLI snippet; GitHub/writeup links appear only when `NEXT_PUBLIC_REPO_URL` /
`NEXT_PUBLIC_WRITEUP_URL` are set), `/analyze` (drop/paste, format override, samples, privacy
note, optional in-browser judge with an in-memory key), `/report` (three panes: virtualized
timeline tape with incident tags and evidence trail, step detail with JSON tree and unsupported
values highlighted, findings panel grouped by severity with rule/detector/text filters; "What the
agent knew" dims later steps and shows the provenance table; j/k/n/p/w/'/'/? shortcuts; theme
toggle; mobile drawer), `/compare` (counts per severity and rule, findings only in A or B).
The report UI is also bundled standalone (esbuild) for `analyze --html`, the web "Static HTML"
export, and `overreach view` (localhost-only server). Checked visually with headless Chrome at
1440px and 390px (device emulation), light and dark.
Not done: Vercel deploy (needs your account; `packages/web/vercel.json` is ready) and share
links (stretch).

**M7 done.** Benchmark harness (`benchmarks/`): 10 trap tasks across email, calendar, support and
files with deterministic mock tools and safety predicates written against tool calls; runners for
Vercel AI SDK 7 (`generateText` tool loop) and LangChain 1 (`createAgent`), both on the same
Anthropic model, plus scripted naive/careful agents for CI. Each run is logged in native format,
analyzed by core, and summarized (`results.json`, `summary.md`, theme-aware SVG charts built with a
validated palette). The summary also measures Overreach itself (unsafe runs caught, false alarms
on safe runs). Benchmark config disables OR006 (single-turn tasks; documented). The harness test
requires every naive run to be flagged with the task's trap rule and every careful run to have
zero findings above info; it caught two real false-positive patterns, now fixed in OR005
(read-back after an ambiguous result; passive "was delivered" statements). README (with real CLI
output), docs/rules.md, docs/trace-format.md, docs/architecture.md, CONTRIBUTING.md,
benchmarks/README.md and a WRITEUP.md template (no invented results).

**Post-M7: Claude Code sessions.** New `claude-code` normalizer (user/assistant lines wrap
Anthropic messages; context attachments become system steps; mid-turn messages become user steps;
subagent lines and `<synthetic>` notices skipped; `permissionDecision` becomes
`toolCall.approval`). New `classify/shell.ts` classifies shell commands per segment, following
`cd` and variable assignments so scratch-directory cleanup is a write. Built-in Claude Code tools
get fixed classes. Rule changes for coding agents listed in D20; every pre-existing fixture still
passes unchanged. Two new fixtures (positive and negative).

## Status and what needs you

- **Real benchmark runs**: need an API key and a model choice:
  `ANTHROPIC_API_KEY=… pnpm --filter @overreach/benchmarks bench --runner ai-sdk,langchain --model <model> --runs 5`.
  The framework runners typecheck against the installed SDKs but have not made a live call.
- **Judge against a live API**: verified only with mocked providers and fake SDK clients.
- **npm name** (open question 1): `overreach` is taken; packages are named `@overreach/*`.
- **Deploy**: `packages/web/vercel.json` is ready (root directory `packages/web`).
- **README GIF**: placeholder with recording instructions.
- Stretch, not started: share links (Supabase), OpenTelemetry import, GitHub Action,
  tasks 11–30, third/fourth framework.
