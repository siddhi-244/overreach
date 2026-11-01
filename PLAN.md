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

| #   | Decision                                                                                                                                                           | Why                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| D1  | **TypeScript 6.0.3**, not 7.x                                                                                                                                      | TS 7 (native Go port) ships no JS compiler API; tsup's `.d.ts` build needs it.                                 |
| D2  | **Zod 4**, JSON Schema via built-in `z.toJSONSchema`                                                                                                               | One source of truth; no extra dependency.                                                                      |
| D3  | ESM-only packages, Node ≥ 22                                                                                                                                       | Simpler builds; Next and modern Node both consume ESM.                                                         |
| D4  | Trace id = sync pure-JS hash (cyrb53 ×2 → 26 hex chars) of normalized steps                                                                                        | Must work identically in browser and Node with no async WebCrypto. Judge cache uses SHA-256 (Node entry only). |
| D5  | Judge package is isomorphic; disk cache is in `@overreach/judge/node`                                                                                              | Lets the web viewer run the judge in-browser with a pasted key later.                                          |
| D6  | Web styling: CSS Modules + global token sheet (section 2 tokens)                                                                                                   | Tokens map 1:1 to CSS vars; no Tailwind config to keep in sync.                                                |
| D7  | Report UI is built once in `packages/web`; an esbuild "standalone" bundle of it is embedded by the CLI for `--html` and `overreach view`                           | One viewer, three surfaces (web, static HTML, local view). Stays inside the specified layout.                  |
| D8  | Rule findings never crash analysis: each rule runs in a try/catch, failures become `info` warnings in the report                                                   | "Never crash on a weird trace."                                                                                |
| D9  | When in doubt a rule lowers confidence/severity rather than staying silent; clean fixtures must have zero findings above `info`                                    | Spec: false positives are worse than false negatives.                                                          |
| D11 | Report adds `warnings` (parse/normalize issues), optional `steps`/`tools` (so a report alone can render the timeline), `generatedAt`, and `judge.rejectedFindings` | Additive to the spec's Report; viewers and `overreach view report.json` need the steps.                        |
| D12 | Thinking / reasoning blocks are skipped with a warning                                                                                                             | Private reasoning is neither evidence nor action; including it would make OR005 misfire on drafts.             |
| D13 | Error detection = explicit flag OR conservative content heuristic, for every format                                                                                | Agents often return errors as plain content without `is_error`.                                                |
| D10 | I will **not** deploy to Vercel or publish to npm myself                                                                                                           | Both are outward-facing and need your accounts. I'll leave them one command away.                              |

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
- [ ] **M3** OR001–OR006 + fixtures + golden tests, CLI `analyze` (terminal + JSON).
- [ ] **M4** OR007–OR010, scoring, redaction, `--fail-on`, Responses API normalizer.
- [ ] **M5** Judge: prompts, Anthropic + OpenAI providers, citation validation, cache, merge.
- [ ] **M6** Web viewer (landing, analyze, three-pane report, "what the agent knew"), static HTML export, `view`.
- [ ] **M7** Benchmark harness (10 tasks, 2 frameworks), README, docs, polish.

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
Next: M3 rules engine, OR001–OR006, golden tests, `analyze`.
