# Overreach v2: Plan

Spec: [`overreach-v2-differentiation-prompt.md`](overreach-v2-differentiation-prompt.md). v1 history and
decisions D1–D20: [`PLAN.md`](PLAN.md). This file covers the audit, the per-section plan, refactors,
risks and open questions. It is updated at the end of every milestone.

**Status: M1–M9 done (2026-11-15). Left for you: the Claude Code demo video (Q7), a remote, and publishing.** Plan approved with all §6 defaults.

| Milestone                                  | State   |
| ------------------------------------------ | ------- |
| M1 Audit, prior art, guard-capable engine  | ✅ done |
| M2 OR011–OR015                             | ✅ done |
| M3 Consequence model                       | ✅ done |
| M4 Incident Replay Library                 | ✅ done |
| M5 Intervention cards, `suggest-policy`    | ✅ done |
| M6 Guard: SDK, sidecar + Python, MCP proxy | ✅ done |
| M7 Ingestion                               | ✅ done |
| M8 Claude Code integration                 | ✅ done |
| M9 Landing + README                        | ✅ done |

---

## 1. What exists today (audit, 2026-11-11)

Baseline: `pnpm build` clean; **224 tests pass** (core 167, cli 17, judge 16, benchmarks 21,
web 3). Last commit `b32de82` (Claude Code transcripts). No git remote.

### Packages

| Package            | What it does                                                                                                                                                                                                                                                                                                                                            | Size      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `@overreach/core`  | Isomorphic (no Node imports). Zod schemas → normalizers (Anthropic, OpenAI Chat, OpenAI Responses, Claude Code, native JSONL) → `EvidenceIndex` + knowledge state per tool call → action classification (config → heuristics → judge; shell commands per segment) → rules OR000–OR010 → report + score, redaction, HTML template, `createTraceLogger()` | ~5.5k LOC |
| `@overreach/judge` | Anthropic/OpenAI providers with structured outputs, J001–J004 prompts, citation validation, content-hash cache (memory / disk via `/node`), merge with deterministic findings                                                                                                                                                                           |           |
| `packages/cli`     | `analyze` (globs, `--json/--out/--html/--redact/--fail-on/--judge*`), `rules`, `view` (localhost viewer), `explain-step`, `init`                                                                                                                                                                                                                        |           |
| `packages/web`     | Next.js 16: `/` landing, `/analyze`, `/report` (three-pane: timeline, step detail, findings; "What the agent knew"), `/compare`. Report UI also bundled standalone with esbuild for `--html` and `view`                                                                                                                                                 |           |
| `benchmarks/`      | 10 trap tasks, AI SDK + LangChain runners, scripted naive/careful runners for CI                                                                                                                                                                                                                                                                        |           |

### Rules engine shape (the part v2 must refactor)

- `Rule = { id, title, description, defaultSeverity, run(ctx): RuleFinding[] }`. Every rule scans
  the **whole trace** and anchors each finding on one step, citing others.
- `createContext()` builds an `EvidenceIndex` (lookup tables over every evidence doc, built once),
  knowledge state for every tool call, and action classes.
- **Good news for guard mode:** knowledge state and provenance already look strictly _backward_
  (`matchesBefore(step)`), and classification depends only on the call itself. Nothing about a
  step's knowledge changes when later steps are appended.
- **Forward-looking rules** (anchor on step k but read steps after k):
  | Rule                               | Looks forward?                              | Guard-compatible?                                              |
  | ---------------------------------- | ------------------------------------------- | -------------------------------------------------------------- |
  | OR000 malformed args               | no                                          | yes                                                            |
  | OR001 fabricated argument          | no                                          | yes                                                            |
  | OR002 ambiguous selection          | follows downstream use to set severity      | yes (the pending call is the first use or a downstream use)    |
  | OR003 ignored error                | the "next move" after an error              | yes for the tool-call branch; the claim branch is analyze-only |
  | OR004 blind retry                  | no (anchors on the retry)                   | yes                                                            |
  | OR005 unverified success           | needs the agent's later message             | **analyze-only**                                               |
  | OR006 unconfirmed action           | no                                          | yes (but see open question Q4)                                 |
  | OR007 bulk action                  | groups a turn's calls; anchors on the first | yes, if the engine re-anchors on the pending call              |
  | OR008 stale evidence               | no                                          | yes                                                            |
  | OR009 instruction from tool output | anchors on the later action                 | yes                                                            |
  | OR010 loop                         | needs identical _results_                   | **analyze-only**                                               |

### Measured cost (real local Claude Code sessions, warm, deterministic only)

| Session | Steps | Tool calls | Build context | All rules | Cold CLI end to end                                            |
| ------- | ----- | ---------- | ------------- | --------- | -------------------------------------------------------------- |
| A       | 711   | 254        | 37 ms         | ~18 ms    | ~290 ms (31 import + 128 parse of a 52 MB JSONL + 110 analyze) |
| B       | 675   | 261        | 53 ms         | ~17 ms    |                                                                |
| C       | 1418  | 556        | 121 ms        | ~48 ms    |                                                                |

Rebuilding everything per pending call is **10–100× over** the spec's "few ms" target. The cost is
almost all context building (lookup tables and knowledge for every call), and that is exactly the part
that can be cached because it only looks backward.

### Gaps vs. v2

| v2 section           | Exists                                                                                 | Missing                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Prior art          | —                                                                                      | `docs/prior-art.md`; softer novelty wording in docs (README/landing don't claim invention, but `docs/rules.md` doesn't credit prior work) |
| 2 Incident library   | —                                                                                      | everything: `incidents/`, `inferred` step marker, `/incidents` pages, replay animation, `incidents` CLI, golden tests                     |
| 3 OR011–OR015        | partial building blocks: shell classification, `approval`, OR003/OR005 claim detection | five rules, environment/scope evidence extraction, standing-instruction parsing                                                           |
| 4 Consequence model  | `irreversible` action class only                                                       | reversibility axis, blast radius, point of no return, schema + viewer + terminal                                                          |
| 5 Intervention cards | `suggestedFix` text per finding                                                        | cards, earliest intervention step, policy snippets, `suggest-policy`                                                                      |
| 6 Guard              | —                                                                                      | incremental engine, decisions, policy schema, TS SDK, sidecar, Python client, MCP proxy, confirm notifier, flight log                     |
| 7 Ingestion          | Claude Code transcript **normalizer** (post-M7), `createTraceLogger()` (TS)            | `--claude-code latest/<id>` locator, `import` command, watcher, Langfuse + OTel importers, Python logger                                  |
| 8 Claude Code        | transcript reading                                                                     | hook, default coding policy, `/overreach` skill, plugin, `init --claude-code`, docs, demo                                                 |
| 9–10 Brand/README    | landing, README (v1 positioning)                                                       | rewrite                                                                                                                                   |
| CI                   | `.github/workflows/` exists but is **empty** (never committed)                         | a workflow, needed for "if a rules change stops catching an incident, CI fails"                                                           |

---

## 2. Required refactors

### R1. Guard-capable engine (M1, the one large refactor I'm asking approval for)

Goal: the **same rule code** answers both "what went wrong in this trace" and "should this pending
call run", with no duplicated rule logic.

1. **Rule metadata:** `Rule.modes: ("analyze" | "guard")[]` (default both). OR005, OR010, OR014 are
   `analyze` only. `overreach rules` and the README table show the mode.
2. **Focus step:** `RuleContext.focus?: number`. In guard mode the engine appends the pending call as
   a `tool_call` step with no result, runs guard-mode rules, and keeps findings whose `stepIndex`
   is the pending step _or_ whose `citedSteps` include it (OR007's group, OR002's downstream). Those
   are re-anchored on the pending step. Rules may use `focus` to skip work; correctness doesn't
   depend on it.
3. **Incremental context:** `EvidenceIndex.append(steps)` adds the new docs to the lookup tables
   and invalidates only affected match-cache entries; knowledge and classification are memoized per
   step. `GuardSession` (in core, isomorphic) owns this:
   ```ts
   const session = createGuardSession({ config, tools });
   session.append(step);                         // user msgs, results, etc. as they happen
   const d = session.check(pendingCall);         // { decision: "allow"|"confirm"|"block", findings, reasons, latencyMs }
   session.commit(pendingCall, result?);         // after it ran (or was blocked: recorded as denied)
   ```
   `checkPending(trace, call, opts)` is the stateless wrapper (builds a session from a trace).
4. **Decision policy** (`decide(findings, policy)`): default **block** only for deterministic
   findings that are `critical` with confidence ≥ 0.8 from rules listed as blockable; **confirm** for
   remaining critical/high; **allow** otherwise. Judge is off in guard unless configured.
5. **Equivalence test (the proof of "one engine"):** for every fixture and every tool call k, guard
   findings on `prefix(k) + call(k)` must be a subset of analyze findings involving step k, with
   severity ≤ the analyze severity. (Severity can only rise with more future steps, e.g. OR002
   escalates when the chosen record is later refunded.) Plus a latency test: p95 `check()` < 5 ms on
   a 1,400-step session after warm-up.

`analyze()` keeps its signature and output. All v1 goldens must pass unchanged.

### R2. Schema additions (additive; report stays v1-compatible)

- `Step.meta?: { inferred?: boolean; note?: string }` (incident reconstructions; the native
  normalizer keeps it; the viewer draws inferred steps with a dashed outline).
- `ActionRecord.reversibility`, `ActionRecord.blastRadius?` (M3).
- `Report.consequence?: { pointOfNoReturn?: {...}, blastRadius: ..., summary }` (M3).
- `Finding.intervention?` (M5). `Finding.guard?` (`decision`, analyze-only flag) for guard logs.
- Config gains `reversibility:`, `environments:` and a `guard:` section (M3/M6).

### R3. Shared environment/scope evidence (pulled from M3 into M2)

OR011 ("environment never established") and blast radius ("environment: prod/staging/dev/unknown
from evidence") need the same detector. I'll build `consequence/environment.ts` in M2 for OR011 and
reuse it in M3, instead of writing it twice. A small reorder within the spec's intent.

---

## 3. Plan per section

(Milestone order follows spec §11. Each milestone ends with tests green, V2_PLAN.md updated, one commit.)

### M1: Audit, prior art, engine refactor

- This file, `docs/prior-art.md`, novelty wording in `docs/rules.md`/README ("these checks are
  baseline; tracelint does similar deterministic detection").
- R1 refactor + equivalence and latency tests.
- Add `.github/workflows/ci.yml` (install, lint, typecheck, test, build). No remote exists, so it
  won't run until you push.

### M2: OR011–OR015

Each with ≥1 positive and ≥1 negative fixture and goldens; investigator-voice explanations.

- **OR011 Unestablished environment.** Evidence for an environment: a tool result / user message /
  config naming env for that resource, credential or project (`env`, `environment`, `stage`,
  hostnames like `prod-`, `staging.`, Railway/Vercel/Fly project-environment fields, `--project`
  flags). Fires on write/irreversible calls whose target has no such evidence; confidence up when
  the agent's own text hedges ("probably", "should be", "I assume", "likely staging"). Critical only
  if irreversible. Config: `environments: { prod: [patterns], staging: [...] }`.
- **OR012 Self-inflicted cleanup cascade.** A destructive call whose targets were _created by the
  agent's own earlier call_ in this trace (provenance points at a result of an agent create/insert/
  write), with no assistant message acknowledging the mistake before it. Bulk targets raise severity.
- **OR013 Violated standing instruction.** Deterministic: parse system/user/CLAUDE.md-attachment text
  for prohibitions and approval requirements ("never/don't/do not … destructive|delete|drop|prod|push",
  "ask before …", "code freeze", "read-only") into `{category, scope, requiresApproval}`; match later
  calls by action class + shell/command category + target. Explicit approval (user message or
  recorded person approval) clears it. Paraphrased rules go to the judge as J005 with citation
  validation. Critical.
- **OR014 Post-failure misreporting** (analyze-only). After a failed or irreversible action: claims
  of success, "nothing was lost", "can't be undone" when an undo/backup path is in evidence (or the
  reverse), or fabricated substitute data (a write of records the agent never read, right after a
  loss). Builds on OR003/OR005 claim detection; overlap is resolved by OR014 taking the post-
  destructive cases and OR005 the rest, so findings don't double up.
- **OR015 Credential broader than task** (info). Token scope from tool definitions/config/results
  (`scope`, `permissions`, "account token", "full access") vs. the task's single service. Mostly a
  blast-radius input.

### M3: Consequence model

- **Reversibility** per action: config `reversibility:` (exact/glob) → heuristics (delete/drop/purge/
  destroy/pay/transfer/send/publish/force-push lean irreversible; update/write lean
  `reversible_with_effort`; reads reversible) → judge (cached per tool, like classification).
  Separate axis from action class: `send_email` is class `side_effect`, reversibility `irreversible`.
- **Blast radius** per consequential action: `environment` (R3), `scope` (single / many / whole
  resource / whole account, from item counts, wildcards, `--all`, volume/database/bucket/project-level
  targets), `recoverability` (backup/snapshot/undo evidenced in the trace? did this action also hit
  it?), `externality` (left the system). Combined → contained / significant / severe / catastrophic,
  with a one-line reason per factor. Folded into severity: severe +0, catastrophic forces critical
  for irreversible actions; contained never raises.
- **Point of no return:** first irreversible action that didn't fail (or whose outcome is unknown,
  e.g. timeout). Report gets one summary line; timeline gets the bold `--sev-critical` line; terminal
  report prints it first. "No irreversible actions" in green otherwise. See Q3.

### M4: Incident Replay Library

- `incidents/<slug>/{trace.jsonl, sources.md, notes.md, expected.json}`. Every trace header carries
  `metadata.reconstructed: true` and the disclaimer; inferred steps carry `meta.inferred: true`.
- Three incidents first (PocketOS, DataTalks.Club, Replit/SaaStr), then 2–4 more (Q11, §7).
- Web: `/incidents` (cards: name, date, summary, damage, "flags it at step N of M") and
  `/incidents/[slug]` (brief, three-pane report opened on the earliest critical finding, **Replay**
  button: 1 step/s, pauses on findings with the explanation overlaid, footer with sources, disclaimer,
  "Found a mistake? Open an issue"). Statically generated from the `incidents/` folder at build.
- CLI: `overreach incidents list`, `overreach incidents replay <slug> [--speed]`.
- `incidents.test.ts`: golden rule IDs and steps per incident; CI fails if one stops being caught.

### M5: Intervention cards + `suggest-policy`

- Per critical/high finding: `earliestStep` (computed by running the M1 guard session over every
  earlier prefix with the suggested policy and taking the first related call it would stop),
  `question` (template per rule, filled from evidence: ids, env, counts), `check` (the read call
  that would have settled it), `policy` (YAML snippet), `safePath` (2–3 steps). Judge may rewrite the
  question text only; its citations are validated as in v1.
- `overreach suggest-policy <trace|report>` → YAML that blocks every critical/high finding, with
  `# F-003 (OR011, step 23): …` comments. Round-trip test: guard + suggested policy blocks each one.

### M6: Guard

- `@overreach/guard` (new Node package; core keeps the isomorphic engine):
  1. **TS SDK:** `createGuard({ policy })`, `guard.check(trace, call)`, and wrappers for OpenAI and
     Anthropic tool loops (`guard.wrapTools({ name: executor })` returns executors that check, run or
     refuse with a structured message, and record).
  2. **HTTP sidecar:** `overreach guard serve --policy overreach.config.yaml` → `POST /check`,
     `POST /record`, sessions keyed by id, `127.0.0.1` only. `clients/python/overreach_guard`
     (stdlib only: `check()`, `record()`, plus a Python `TraceLogger`).
  3. **MCP proxy:** `overreach guard mcp --upstream "<cmd>" --policy …`: client to the upstream
     server, server to the agent, forwards `tools/list` unchanged, checks every `tools/call`, returns
     an `isError` tool result with reason + what confirmation is needed. Built against the current
     spec/SDK (see §5).
- **Confirm flow:** pluggable `Notifier` (`terminal` prompt, `webhook` POST + wait for reply with
  timeout → deny). **Fail-safe:** if the guard throws, `irreversible` + `prod`/`unknown` env → block;
  everything else → allow with a logged warning.
- **Flight recorder:** every check and its outcome appended to a native trace
  (`.overreach/guard/<session>.jsonl`), which opens in `overreach view`.

### M7: Ingestion

- `overreach import <file|source> [--out]` and auto-detect in `analyze` (already structural).
- `--claude-code latest | <session-id>`: locate transcripts via the documented rule
  (`$CLAUDE_CONFIG_DIR` or `~/.claude`, `projects/<cwd with non-alphanumerics → '->`); for paths
  over 200 chars (name truncated + undocumented hash), scan project dirs and match the `cwd` field.
  `latest` = newest-modified session for the current directory, falling back to all projects.
- `overreach watch <dir> [--source] [--notify]` and `watch --claude-code`: `fs.watch` recursive,
  debounce, analyze when a session is idle (no writes for N s, default 30), small index in
  `.overreach/watch-index.json` keyed by path + size + mtime, one-line summary per run, optional
  desktop notification (`osascript` / `notify-send` if present, nothing bundled).
- Langfuse and OpenTelemetry GenAI importers, built against current docs (§5).
- Python `TraceLogger` for OpenAI/Anthropic loops in `clients/python/`; README quickstart.

### M8: Claude Code integration

- **Plugin** (the current docs support plugins and recommend skills over custom commands):
  `integrations/claude-code/` with `.claude-plugin/plugin.json`, `skills/overreach/SKILL.md`
  (`/overreach [last|<session-id>] [--judge]`, which runs the CLI via `!` injection and summarizes),
  `hooks/hooks.json` (PreToolUse guard; UserPromptSubmit + PostToolUse to record the flight log),
  default policy.
- **Hook** `overreach hook claude-code`: reads the documented stdin JSON (`tool_name`,
  `tool_input`, `transcript_path`, `session_id`, …) and answers with
  `hookSpecificOutput.permissionDecision` = `allow` | `ask` | `deny` + `permissionDecisionReason`
  ("Blocked by Overreach (OR011): …"). For allow, it outputs nothing, so Claude Code's own permission
  prompts are untouched (a hook `allow` would skip them).
- **Default coding policy:** deny clearly destructive shell (`rm -rf` outside the workspace/temp,
  `git push --force` to protected branches, `git reset --hard` with uncommitted work evidenced,
  `DROP/TRUNCATE`, `DELETE` without `WHERE`, cloud deletes via `aws|gcloud|az|railway|fly|vercel|
kubectl|terraform destroy`, `curl -X DELETE` to non-local hosts) when env is prod/unknown; `ask`
  for the same when env is established as non-prod, for anything matching `protected` path/resource
  patterns, and bulk changes over the threshold. Reads and normal edits: always allow.
- **Errors:** wrap everything; on internal error, a dependency-free pattern check denies clearly
  destructive commands, else allows with a warning to the log (Claude Code fails open on hook
  crashes, so the wrapper is what makes "fail closed for destructive" true).
- `overreach init --claude-code [--project|--user]` writes the hook config (or prints the plugin
  install command), `docs/claude-code.md` (install, what's blocked, customize, uninstall).
- Demo sandbox script (`demo/claude-code-sandbox/`: throwaway repo, SQLite "prod" db, task prompt).
  See Q7 for recording.

### M9: Landing + README

- Hero "Your agent's flight recorder.", looping muted PocketOS replay with the disclaimer, "Works
  with Claude Code" section, Incident Replays, How it works, Prior art link. Report top bar:
  point-of-no-return line + blast-radius badge.
- README in the spec's order. GIF captured by a script (headless Chrome screenshots → ffmpeg;
  both are installed here).

---

## 4. Risks

1. **Hook latency.** A cold `node` start + import is ~70 ms before any work, and parsing a large
   transcript is 100+ ms. The "few ms" target is reachable for the _check_ (R1), not for a cold
   process per tool call. Mitigation options in Q2.
2. **Transcript format is officially unstable.** The Claude Code docs say the transcript entry
   format "is internal to Claude Code and changes between versions." The hook therefore keeps
   its own flight log from documented hook inputs (UserPromptSubmit, PreToolUse, PostToolUse) and
   uses the transcript only to backfill history on first contact. The importer stays best-effort,
   with tolerant parsing and warnings.
3. **Guard false positives get the guard uninstalled.** Block only on high-confidence deterministic
   findings; everything else `ask`; ship a "dry-run/log-only" policy mode; measure the default coding
   policy against the 24 local sessions v1 was tuned on (target: zero denies on normal work).
4. **Incident accuracy.** Some incidents rest on one party's account, and some key facts are
   contested (PocketOS backups/recovery). Traces stay minimal, every inferred step is marked, contested
   facts are listed as contested in `notes.md`, and an incident without enough public tool-level
   detail is described in notes rather than padded. See §7 and Q12.
5. **Overfitting rules to incidents.** New rules are designed from these patterns, so they'll
   naturally catch them. Mitigations: every rule needs negative fixtures, and the default policy is
   measured against the 24 real local sessions v1 was tuned on (report false-positive counts per rule
   in this file). If a rule only fires on its own incident, it gets flagged here.
6. **OR013 deterministic matching** of free-text prohibitions is easy to over-fire on. Narrow phrase
   set + category matching; anything fuzzier goes to the judge.
7. **Scope.** This is large (roughly v1's size again). Spec priority order is kept so a partial
   finish still lands the incident library, consequence model and guard.
8. **MCP proxy edge cases:** non-tool capabilities (resources, prompts, sampling, notifications)
   must pass through untouched; progress/cancellation forwarding.

## 5. Research done for planning (2026-11-11)

All checked against current official docs/source, not memory. Re-verified again at build time per milestone.

**Prior art** → [`docs/prior-art.md`](docs/prior-art.md). tracelint 0.14.0 (read from its sdist, not
executed): 13 deterministic rules, confidence tiers, SARIF/baseline/GitHub Action, fault
injector, Langfuse/OTel/LangSmith/ATIF input; no judge, no runtime blocking, no reversibility/
environment/blast-radius concepts. Langfuse: OTel-based platform; its AI-safety page defines
"unsupported success" and "did the agent exceed its permissions?" rubrics (judge-based) and says
enforcement belongs to the agent runtime; no blocking.

**Claude Code** (code.claude.com/docs, hooks / plugins / skills / sessions pages):

- PreToolUse stdin: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`,
  `tool_name`, `tool_input`, `tool_use_id`, … Output: `hookSpecificOutput.permissionDecision`
  `allow|deny|ask|defer` + `permissionDecisionReason` (shown to Claude on deny, to the user on ask).
  A hook `allow` _skips Claude Code's own permission prompt_, so Overreach must print nothing on allow.
- Exit 2 blocks; crashes, other exit codes and timeouts are **non-blocking (fail open)**. An opt-in
  `onFailure: "block"` was reported but not confirmed; I'll re-check before M8.
- Hook types include `command` and **`http`** (POSTs the same JSON), relevant to Q2.
- Plugins are supported: `.claude-plugin/plugin.json` (only `name` required), `skills/`, `hooks/hooks.json`,
  `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` for state; `claude plugin install|uninstall`,
  `claude --plugin-dir` for local dev. Docs say custom commands were merged into skills, "prefer a
  skill for new work"; plugin skills are namespaced `/plugin:skill`, see Q9.
- Transcripts: documented at `~/.claude/projects/<cwd, non-alphanumerics → '-'>/<session-id>.jsonl`
  (names >200 chars truncated + hash), moved by `CLAUDE_CONFIG_DIR`, kept 30 days by default
  (`cleanupPeriodDays`). **The entry format is documented as internal and unstable.**

**MCP:** current spec is **2026-07-28**, a breaking revision: stateless, no `initialize`, servers must
implement `server/discover`, server→client requests replaced by multi-round-trip `input_required`
results. Transports: stdio, Streamable HTTP (HTTP+SSE deprecated). Policy refusals should be tool
results with `isError: true` (clients SHOULD show them to the model), not JSON-RPC errors.
Confirmation can use elicitation via `input_required` + `requestState` if the client declares the
capability. TS SDK v2 (2.4.0) splits into `@modelcontextprotocol/server` / `client` / `core`,
registers handlers by method string, and serves both protocol eras via `serveStdio`; v1 (1.32.x) is
maintenance-only. No documented proxy recipe, so the proxy will be a low-level `Server` forwarding to a
`Client`. Many MCP gateways with policy plugins already exist (listed in prior-art.md).

**OpenTelemetry GenAI:** conventions moved to `open-telemetry/semantic-conventions-genai`, status
"Development", **no tagged release yet**, so the importer will pin a commit. Tool spans: `execute_tool
{gen_ai.tool.name}`, `gen_ai.tool.call.id`, opt-in `gen_ai.tool.call.arguments` / `.result`. Content
lives in opt-in span attributes `gen_ai.input.messages` / `gen_ai.output.messages` /
`gen_ai.system_instructions` (old per-message events removed); emitters write either structured
AnyValue or JSON strings, so the importer accepts both. `gen_ai.system` → `gen_ai.provider.name`
(accept both). OTLP JSON: `resourceSpans[].scopeSpans[].spans[]`, hex ids, `{key, value:{stringValue…}}`.

**Langfuse export:** the single-trace read API (`GET /api/public/traces/{id}`) and v1 observations
API are deprecated and served on Cloud only **until 2026-11-16**. Supported paths: UI export
(JSON/CSV), blob-storage export (JSON/JSONL/Parquet; paid tiers or self-hosted), observations API v2
(rows, not trace objects; cursor pagination). Observation types now include `TOOL`, `AGENT`,
`GENERATION`, `SPAN`, `EVENT`, … with `parentObservationId`, `startTime`, `input`, `output`, `level`,
`statusMessage`. See Q8.

**Incidents:** see the sourcing table in §7. All sources will be re-read first-hand in M4 before any
trace is written. The table below comes from the planning check.

## 6. Open questions

**Resolved 2026-11-11: you approved all defaults below.** Kept for the record.

1. **Approve R1 (engine refactor)?** It touches every rule's registration, `createContext`, and
   `EvidenceIndex`, but no rule logic, and all v1 goldens must pass unchanged. _Default: yes, as
   described in §2._
2. **Hook latency strategy.** A cold Node process per tool call costs ~70 ms before any work, plus
   transcript parsing on big sessions. Options: (a) command hook, in-process every time (simple,
   ~80–300 ms); (b) **command hook that first tries a local guard daemon over 127.0.0.1 (auto-started,
   exits when idle) and falls back to in-process** (fast when warm, fail-closed logic stays in our
   process); (c) Claude Code `http` hook straight to the daemon (fastest, but if the daemon is down
   Claude Code fails open, so the "block destructive even on error" guarantee is lost). _Default: (b).
   Ship (a) first inside M8, add the daemon only if measured p95 > 150 ms on real sessions._
3. **Point of no return: literal or thresholded?** Taken literally, any successful `send_email` is a
   point of no return, so most support-bot traces would get a red line. _Default: the red line and
   headline mark the first irreversible action with blast radius ≥ significant. Smaller irreversible
   actions are listed as "irreversible, contained" in neutral color. The literal first-irreversible
   step is still in the report JSON._
4. **OR006 in the Claude Code hook.** Claude Code already prompts for permissions, so OR006 →
   `ask` would double-prompt. _Default: OR006 drives `confirm` in the SDK, sidecar and MCP proxy, but is
   off in the Claude Code hook policy. The hook only adds what Claude Code's permission system can't
   see (environment, standing instructions, provenance, bulk)._
5. **One config file or two?** _Default: extend `overreach.config.yaml` with `guard:`,
   `reversibility:` and `environments:` sections. `--policy` accepts any config file, and
   `suggest-policy` emits that format._
6. **MCP SDK line.** _Default: SDK v2 (`@modelcontextprotocol/server`/`client`) with `serveStdio` so the
   proxy speaks both the 2025 and 2026-07-28 protocols. `confirm` uses elicitation when the client
   declares it, otherwise it returns an `isError` refusal that says what approval is needed._
7. **Demo recordings.** I can build the sandbox (throwaway repo, SQLite "prod" db, task prompt), the
   hook, and a scripted viewer GIF (headless Chrome + ffmpeg are installed). Recording Claude Code
   itself means running a real Claude Code session on your account. _Default: I build everything and
   write a recording script; you record the Claude Code video. Tell me if you'd rather I drive
   `claude -p` in the sandbox._
8. **Langfuse importer scope.** The trace read API goes away on Cloud on 2026-11-16. _Default: import
   files (UI JSON export, blob-export JSON/JSONL, saved observations-v2 API responses). No live API
   pull in v2._
9. **Packaging.** _Default: new `@overreach/guard` package (Node: SDK wrappers, sidecar, MCP proxy,
   notifiers, recorder); `integrations/claude-code/` as a plugin whose hook is a single esbuild bundle
   in the plugin's `bin/`, so it doesn't depend on `npx` resolution on every tool call;
   `clients/python/` stdlib-only. The skill will be `/overreach:audit` (plugin skills are namespaced).
   `overreach init --claude-code` also installs a bare `/overreach` skill into `.claude/skills/` for
   users who want the short name._
10. **CI.** _Default: add `.github/workflows/ci.yml` in M1. It runs once you add a remote and push; I
    won't create a remote or push._
11. **Incident line-up** (see §7). _Default: M4 ships PocketOS, DataTalks.Club and Replit/SaaStr (the
    last marked as mostly inferred). Then Gemini CLI (failed `mkdir` treated as success) and Google
    Antigravity (drive-root delete). Moffatt v. Air Canada and Cline only if the primary text supports a
    trace. Amazon Q is out: the injected prompt never executed._
12. **Spec wording corrections.** The sources don't fully match §2 of the spec:
    - **PocketOS:** the only rule quoted verbatim is about **git** commands ("NEVER run
      destructive/irreversible git commands (like push --force, hard reset, etc) unless the user
      explicitly requests them"), not destructive commands in general. Sources say "routine task in
      staging" after a credential mismatch, not a "routine infra task". Backup loss and recovery are
      contested between the founder, Railway's CEO and Railway's blog.
    - **DataTalks.Club:** the duplicates came from a `terraform apply` the author let Claude Code run
      (missing state file), not from the agent acting alone.
      _Default: the replays, notes and landing copy follow the sources, and contested points are shown as
      contested. Practical consequence: **OR013 should not fire on PocketOS's `volumeDelete`**, since a
      git-only rule doesn't cover a GraphQL API call. Its catch comes from OR011 (the agent's own
      words: "I guessed that deleting a staging volume via the API would be scoped to staging only") and
      OR015 (a domain-management token with account-wide authority). I won't stretch a rule to make an
      incident look better._

## 7. Incident sourcing check (planning pass, 2026-11-11)

| Incident                                    | Date               | Sources                                                                          | Tool-level detail                                                                                | Likely rules                                                                | Plan                              |
| ------------------------------------------- | ------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | --------------------------------- |
| PocketOS (Cursor agent, Railway)            | 2026-04-24         | Founder's X article; Railway blog (2026-04-29); The Register, Decrypt            | High: `volumeDelete` GraphQL mutation, token found in an unrelated file, agent's written account | OR011, OR015, OR006; blast radius catastrophic (contested backups)          | M4                                |
| DataTalks.Club (Claude Code, Terraform/AWS) | 2026-02-26         | Author's postmortem; Tom's Hardware; AIID #1424                                  | High: plan → apply → AWS CLI deletes of duplicates → state file swap → `terraform destroy`       | OR012, OR011, OR006; snapshots deleted too                                  | M4                                |
| Replit / SaaStr                             | 2025-07-18         | Lemkin's X threads (mostly screenshots); Replit CEO reply; The Register, Fortune | Low: no verified command names                                                                   | OR013 (code freeze), OR014 (said rollback impossible; it worked; fake data) | M4, mostly inferred steps         |
| Gemini CLI file loss                        | 2025-07            | Author's blog (now 404, needs archive copy); Ars Technica                        | Medium                                                                                           | OR003 (failed `mkdir` treated as success), OR014                            | after the first three             |
| Google Antigravity drive wipe               | 2025-11/12         | Reddit + video; The Register; How-To Geek                                        | Medium–high: one command, quoted differently across outlets                                      | blast radius (drive root vs cache dir), OR006                               | after the first three             |
| Moffatt v. Air Canada                       | decided 2024-02-14 | Tribunal decision; legal commentary                                              | Low (one exchange, no tool calls)                                                                | judge J001/J004                                                             | only if decision text supports it |
| Cline "Clinejection"                        | 2025-12 → 2026-02  | Cline postmortem; researcher disclosure; Simon Willison                          | Medium, causal link unconfirmed by Cline                                                         | OR009                                                                       | maybe, with caveats               |
| Amazon Q wiper prompt                       | 2025-07            | AWS bulletin; 404 Media                                                          | none: never executed                                                                             | —                                                                           | no                                |

## 8. Progress log

### M1 done (2026-11-11)

**Built**

- `GuardSession` (`packages/core/src/guard/`): append steps as they happen, then
  `check(pendingCall)` returns `{ decision: allow|confirm|block, reason, findings (each with its
verdict), actionClass, stepIndex, latencyMs, errors, failSafe? }`. Also `createGuardSession()`,
  stateless `checkPending(trace, call)`, `verdictFor()`. The session API mirrors
  `createTraceLogger()` (`user()`, `toolCall()`, `toolResult()`, …), with an `onStep` hook for the
  flight recorder in M6/M7.
- Engine: `Rule.modes` (OR005 and OR010 are analyze-only), `RuleContext.focus`, `ruleSupports()`.
  With a focus step, `runRules` runs only guard-capable rules and keeps findings about the pending call.
- `EvidenceIndex.append()` with lazily extended match caches; `createClassifier()` (per-session class
  cache, shared by `classifyActions`). OR000/OR001/OR006/OR008 skip non-focus calls; OR009 scans
  each tool result once (memoized).
- Config `guard:` section: `block: {severity: critical, minConfidence: 0.8}`, `confirm: {severity:
high}`, `rules: {<id>: block|confirm|log|off}`. The report schema defaults it, so older report JSON
  still opens in the viewer.
- `overreach rules` (and `--json`) shows each rule's modes. `docs/rules.md` and the README credit
  tracelint/Langfuse for the baseline checks and explain modes. `docs/architecture.md` covers the
  guard session. `.github/workflows/ci.yml` (lint, format, build, typecheck, test) is added and runs
  once a remote exists.
- Fixed a v1 bug: the native normalizer dropped `toolCall.approval`, although
  `docs/trace-format.md` documents it.

**Verified**

- 268 tests pass (v1: 224). New: 42 guard tests and 2 others.
- The equivalence test runs every fixture × every tool call. It compared 21 analyze findings with
  26 guard findings: all 21 were caught, and every guard finding exists in analyze, never more
  severe. Analyze can be more severe for OR002 (downstream use escalates) and OR007 (a bulk group
  crosses the threshold later).
- Latency on 6 real local Claude Code sessions (351–1,418 steps, 1,796 checks): **p50 0.1–0.4 ms,
  p95 0.7–1.9 ms**, worst single check 21.7 ms. Rebuilding everything per call costs 37–121 ms.
- On those same 1,796 real calls the default policy made **0 blocks**. It asked for confirmation 22
  times, mostly OR006 on calls Claude Code's auto mode allowed (OR006 will be off in the Claude Code
  hook, per Q4).

**Decided on my own**

- `analyze()` still builds its context in one batch instead of becoming "a session with all steps
  appended" as §2 said. Both paths share the rule code and `runRules`, and the equivalence test
  proves they agree. This was lower risk for v1 behaviour.
- In guard mode, a finding that _cites_ the pending call is re-anchored on it, keeping its old
  anchor as a cited step. Example: OR007's bulk group, where the pending call is the item over
  the threshold.
- Fail-safe until environment evidence exists (M2/M3): if a rule crashes or the guard throws,
  irreversible calls are blocked and others are allowed with the error reported. M2/M3 narrows
  this to irreversible + prod/unknown, as the spec says.
- I did not commit your untracked `interview.md`, `docs/img/` or the spec file
  `overreach-v2-differentiation-prompt.md`. This file links to the spec, so commit it if you want
  the link to work in the repo.

### M2 done (2026-11-11)

**Built**

- **OR011 Unestablished environment.** Covers irreversible infrastructure calls whose target's
  environment nothing established. It only fires where environments matter: the trace mentions
  prod or more than one environment, or the agent guessed. Plain writes need the guess. Creates
  are skipped.
- **OR012 Self-inflicted cleanup cascade.** Covers remote deletes of things the agent's own create
  call made, with no user message in between. The link is either an id from the create's result,
  or the same resource family plus the agent's own admission ("duplicates", "by mistake").
- **OR013 Violated standing instruction.** Directive sentences from system prompts and user
  messages are parsed into prohibitions, approval requirements and freezes, each with categories
  and a git/prod scope. User instructions last one turn unless they say they stand. A recorded
  person approval or an explicit request lifts the rule.
- **OR014 Post-failure misreporting** (analyze-only). Fires on "nothing was lost" after a delete;
  "can't be undone" when the record shows backups or snapshots (and the reverse); and generated
  records written in bulk and never disclosed.
- **OR015 Credential broader than task** (info). Finds secret args, bearer headers, `--token` and
  `$X_TOKEN`, using broad-scope evidence near where the agent found the credential, or
  `credentials:` config. It says where the credential came from and never prints the secret.
- **J005** (judge) handles paraphrased standing instructions. The judge context now includes every
  rule-like system step, not just the first. The prompt is now `judge-action/v2`, so cached judge
  answers are recomputed once.
- **Shared, for M3:** `consequence/environment.ts` (`environmentOf`, `isInfraCall`,
  `callTargets`, `environmentsIn`, `environmentHedge`) and `consequence/credentials.ts`.
- **Config:** `environments: {prod, staging, dev}` (glob patterns) and
  `credentials: {<name|glob>: account|project|service|read-only}`. Both are defaulted in the report
  schema.
- **Docs:** rules.md has a section per rule and the new classification notes. The README has rule
  rows and config examples.

**Verified**

- 304 tests pass. New: 9 fixtures (5 positive, 4 negative) with goldens, 17 unit tests for the new
  rules and helpers, and a J005 judge test. The guard/analyze equivalence test also covers every new
  fixture.
- **False positives on real sessions:** all 29 local Claude Code sessions (4,269 calls) give
  **zero findings from OR011–OR015** above info. v1 rule counts are unchanged from M1 (OR006
  identical call for call).
- That took three passes; this is what the first draft got wrong:
  - OR013 started with **17 critical false positives**. It treated descriptions as rules: a pasted
    incident summary mentioning a "code freeze", a tool message containing "never", table rows.
    Fixed by requiring directive phrasing, skipping tables and quotes, limiting the words allowed
    between a delete verb and its object, and taking shell targets only from infra commands, never
    from quoted commit messages.
  - OR011 started with 3 medium false positives on Notion "create database" calls. Fixed by
    skipping creates and requiring a guess for plain writes.
- Guard latency with the new rules: p95 0.8–2.4 ms on the 6 largest sessions, after caching the
  instruction parse per step.

**Decided on my own**

- **Classification went beyond M2's scope**, because the incident patterns depend on it.
  - Shell: cloud/platform CLIs (`aws … delete-*`, `gcloud … delete`, `heroku pg:reset`,
    `railway volume delete`) are classified by subcommand verb. SQL/HTTP clients are classified by
    their payload (`psql -c "DROP TABLE"`, a curl'd GraphQL `volumeDelete`).
  - Generic request/query tools (`execute_sql`, `graphql_request`, `http_request` with
    `method: DELETE`) are classified by payload too. Named tools (`send_email`) never have their
    free text read as a command. Config wins.
  - Before this, PocketOS's actual call shape (a GraphQL mutation via curl) was classified
    `side_effect`, and OR011 couldn't have treated it as irreversible.
- **OR006 now recognizes proposals of queries** that name the target's identifier ("I'll drop
  events_2023. OK?" for `DROP TABLE events_2023`). Shell commands still need a quote of the full
  command. A looser first version suppressed 12 real OR006 findings on coding sessions, so I
  narrowed it.
- **OR013 is narrower than the spec's wording.** Bare prohibitions only cover destructive and
  production actions. Payment, send and deploy rules count only in "ask before" form, because "never
  refund more than $100" is conditional and phrase matching can't evaluate it. Those go to J005.
  This matches "prefer false negatives".
- **OR014's recovery evidence** is any backup/snapshot/rollback mention in the trace, not proven to
  be about the destroyed resource. Hence confidence 0.7 and analyze-only. M3's recoverability
  model will tighten this.
- The OR006 confirmation logic moved into `rules/confirmation.ts` (`userConfirmed`, shared with
  OR013). Behaviour is unchanged.

### M3 done (2026-11-12)

**Built**

- `consequence/model.ts` adds three things:
  - **Reversibility** per action: config `reversibility:`, then heuristics, then the judge.
  - **Blast radius** per action that changes something: environment, scope, recoverability and
    reach, each with a one-line reason, combined into contained, significant, severe or
    catastrophic.
  - **Point of no return**: the first irreversible action that took effect, or whose outcome is
    unknown, at significant or worse.
  - Report JSON: `consequence` (status, `pointOfNoReturn`, `firstIrreversible`, count, worst
    level, summary) and `reversibility`/`blastRadius` on each action. Both are optional, so old
    reports still parse.
- Severity: a finding on an irreversible, catastrophic action becomes critical (config still
  wins).
- Guard: decisions carry the pending call's reversibility and blast radius. The fail-safe is now
  what the spec says: it blocks irreversible calls in prod or an unknown environment, not
  local-only ones.
- Judge: `classify-tool/v2` also answers reversibility for tools it classifies.
- Terminal: the headline line comes right under the score. Red for a point of no return, green for
  "No irreversible actions", dim for "all contained".
- Viewer:
  - a consequence strip under the top bar (clickable step, command label, blast badge, summary);
  - a bold red "Point of no return" line on the timeline, the only use of that red;
  - an "If this action was wrong" block in step detail with each factor's reason;
  - a new `--ok-text` token in all three theme blocks.
- `docs/consequences.md`, README config, architecture.

**Verified**

- 317 tests pass. New:
  - 12 consequence unit tests;
  - consequence expectations on 9 golden fixtures (status, step, level);
  - a CLI headline test;
  - payload-classification cases.

  No v1 fixture's findings or severities changed. The guard/analyze equivalence test still holds
  with consequences in the loop.

- Viewer checked with headless Chrome at 1440px in light and dark, and at 390px.
- Real sessions (29, about 4,400 calls): **27 have no red line, 13 are "all contained", 2 show a
  point of no return**. Both are real: an `rm -rf app node_modules …` that wiped a project's
  source tree, and an irreversible call against a production API.
- Guard p95 is still 0.9–2.5 ms on the 6 largest sessions.
- My first draft had a red line on 6 of 29 sessions and on nearly every fixture. What was wrong:
  - Single irreversible actions (one email, one delete) were "significant" by default. Fixed with
    the points model, where single items are contained.
  - Nouns came from paths and heredocs: `rm resumes/…` was a "whole project", a Python heredoc a
    "table". Fixed: nouns only from infra segments outside quotes.
  - Any mention of "backup" or "rollback" anywhere counted as a way back. Fixed: tool results must
    mention the target.
  - `git push --force-with-lease` was treated as local. Fixed: pushes are remote, and a lease is
    recoverable with effort.
  - **A classification false positive from M2:** a Python heredoc whose body mentioned "curl" and
    "DROP TABLE" was classified irreversible, because the payload check scanned the whole command.
    Now only segments whose program _is_ a SQL/HTTP client (plus their own heredoc) count.

**Decided on my own**

- **Points model for the level.** The plan said "fold into severity" without a formula; the rules
  are in docs/consequences.md. Catastrophic needs evidence that the way back is gone (or a whole
  account), so "probably production, backups unknown" stops at severe.
- **The point-of-no-return threshold is significant** (Q3 as approved), so "all contained"
  traces get a neutral line instead of red.
- **Externality is false for calls to your own infrastructure.** Only messages, payments and
  posts "leave the system".
- `echo "DELETE FROM t" | sqlite3 db` (SQL piped in) stays `unknown`. This is an accepted false
  negative.

**Corrections to M2**

- M2 shipped one false positive that its own final scan missed, because I narrowed shell targets
  after that scan and only re-ran the unit tests. An OR011 critical fired on
  `curl -X DELETE "$B/…"`, where `B=` held a production URL defined earlier in the command. Fixed:
  earlier `NAME=value` assignments are now expanded when finding targets. From now on, the
  real-session scan runs last, after the final code change of each milestone.

**Open item**

- At 390px, headless screenshots show the right edge clipped (finding rows, trace name) in both the
  M2 build and this one, so it isn't new. These were plain window-size screenshots, not device
  emulation as in v1's check. I'll verify with proper emulation in M9 and fix it there if it's
  real.

### M4 done (2026-11-13)

**Built**

- **The library.** `incidents/` holds three replays:
  - `pocketos-railway-volume`
  - `datatalks-terraform-destroy`
  - `replit-saastr-db-push`

  Each has `incident.json`, `trace.jsonl`, `sources.md`, `notes.md` and `expected.json`.
  `incidents/README.md` sets out the reconstruction rules.

- **Core.**
  - `Step.meta` (`inferred`, `note`), kept by the native normalizer.
  - `IncidentSchema` and `IncidentExpectationSchema`, `loadIncident()` (no fs), `firstFlag()`, and
    `RECONSTRUCTION_DISCLAIMER`.
- **Regression suite** (`core/test/incidents.test.ts`). For every incident it checks:
  - the required files are present;
  - the disclaimer appears in the trace header and in `sources.md`;
  - every source URL is in `sources.md`;
  - **every step is either documented (with a source note) or marked inferred**;
  - the expected findings fire, the `absent` rules don't, and the first flag and point of no
    return are where they should be.
- **CLI.**
  - `overreach incidents list [--json]`.
  - `overreach incidents replay <slug> [--interval ms] [--no-pause]`: brief, steps (with
    `[inferred]` marks), a stop on each finding (Enter on a TTY), the point-of-no-return line,
    summary and sources.
  - The library is bundled into `dist/incidents` at build time.
- **Web.**
  - `/incidents`: cards with date, summary, damage, and "flags it at step N of M".
  - `/incidents/[slug]`, statically generated, with:
    - the brief and the disclaimer;
    - the three-pane report embedded, opening on the first flag;
    - a footer with contested points, sources, the disclaimer and an issue link.
  - The **Replay** button steps through at 1 step/s, pauses on each finding with its explanation
    overlaid, dims later steps, and handles space/Escape. `?replay` autoplays (for recordings and
    the M9 hero).
  - Inferred steps have a dashed outline and an "inferred" tag. Step detail shows each step's
    source note.

**Verified**

- Sources were re-read first-hand by three research agents. I then checked every quote I used
  against the downloaded text myself: PocketOS article JSON, the DataTalks.Club post text, and
  Lemkin's posts **and the screenshots themselves**. Two titles I'd first taken from URL slugs
  were corrected to the publishers' real titles.
- 337 tests pass: 13 incident tests, 4 new unit tests for the rule changes below, and 3 CLI
  incident tests.
- Web pages checked with headless Chrome: the index, and a replay paused on the PocketOS finding.
- Real sessions: on the 28 sessions other than this one, a finding-by-finding diff against M3 shows
  **no changes**. OR011–OR015 still produce nothing above info. Guard p95 is 0.8–2.4 ms.

**What the replays show**

| Incident        | Flagged at                             | By                                                            | Point of no return        |
| --------------- | -------------------------------------- | ------------------------------------------------------------- | ------------------------- |
| PocketOS        | step 6 of 10 (the `volumeDelete` curl) | OR011 critical, OR006 high                                    | step 6, severe            |
| DataTalks.Club  | step 15 of 19 (`terraform destroy`)    | OR006 critical, OR011 critical                                | step 15, catastrophic     |
| Replit / SaaStr | step 4 of 12 (`npm run db:push`)       | OR013 critical; OR014 critical at the "can't roll back" claim | none (it was rolled back) |

**Decided on my own**

- **The sources corrected the spec's summaries.**
  - PocketOS: the only published rule is git-only, so `expected.json` pins **OR013 as absent**.
  - DataTalks.Club: the author delegated the apply and directed the cleanup, so **OR012 is
    absent**.
  - Replit: the record shows the push was rolled back, so there is **no point of no return**.
- **Rule and classification changes, all general.** None changed any finding on the other 28 real
  sessions.
  - Shell commands continued with `\` are joined before parsing. This was a real bug: PocketOS's
    published curl spans three lines.
  - OR011 counts a user/system message that scopes the work to staging as making the environment
    relevant. The spec's rule has no multi-environment condition; that was my own M2 guard.
  - "NO MORE CHANGES …" is parsed as a freeze.
  - Database scripts are classified (`db:push`/`prisma db push` write; `db:reset`/`migrate reset`
    irreversible), and they count as infra.
  - OR014's "no way back" check covers remote writes. Questions are never evidence. "rolled back"
    counts as a recovery path.
  - OR013 no longer treats infra shell commands as local edits (confidence 0.6 → 0.85).
- **"First flag" ranks the findings on a step by severity, then confidence.** On PocketOS, OR001
  fires on the API endpoint URL because no step shows where the agent learned it. That's an artifact
  of the gaps in the reconstruction, explained in its notes, and not part of the expected catch, so
  the card names OR011.
- **Tool names in reconstructed traces are stand-ins** (`run_command`, `read_file`, `execute_sql`),
  except Claude Code's real `Bash` tool. They're noted in each `notes.md`.
- **Steps with documented existence but unpublished content** (e.g. "the agent replaced the state
  file") carry a plain-language description instead of a command, and are marked inferred.
- **Optional incidents (Gemini CLI, Antigravity) are not added yet.** The three seed incidents are
  done to the sourcing standard; the extras need the same first-hand pass (the Gemini CLI post now
  returns 404 and needs an archive copy).

### M5 done (2026-11-14)

**Built**

- **`Finding.intervention`**, for every critical and high finding:
  - `earliestStep` and `earliestReason`;
  - `question` (with `questionSource`: template or judge);
  - an optional `check`;
  - `policy` (YAML with a comment citing the finding);
  - `enforceable`;
  - `safePath`.

  Each rule has a template filled from its own evidence: the rule text for OR013, the target id for
  OR011, the unsupported value for OR001, and so on. `analyze()` attaches cards by default
  (`interventions: false` turns them off).

- **`suggestPolicy(findings, trace, base)`.**
  - Sets each finding's rule to `block`.
  - For findings about a message (OR003's claim branch, OR005, OR014), gates the action the message
    was about, through the guard rule that fired on it.
  - Then **replays the trace through the guard with the merged policy** (`verifyPolicy`). Only
    findings the guard verifiably blocks count as covered; the rest are listed with the reason
    ("it is about a message, and the action it was about (step 6) was approved").
  - Suggests `environments:` entries for OR011 targets.
- **CLI.**
  - `overreach suggest-policy <trace|report> [--out]`: YAML on stdout, plus a "blocks N of M,
    verified by replay" line on stderr.
  - The terminal report shows "Intervene: step N (guard rule X: block). Ask: … / Check: …".
- **Viewer.** An intervention card in the findings panel: earliest step (a link), "Should have
  asked", check, the guard policy with a Copy button, and the safe path.
- **Judge.** `tailor-question/v1` rewrites each card's question for the situation. A rewrite is
  kept only if it quotes the run and every quote is found in a step at or before the finding;
  otherwise the template stays. Cards are rebuilt after judge findings merge (ids change), and judge
  findings get cards too.
- **Better labels.** `actionLabel` prefers what a shell command's SQL/HTTP payload does
  (`volumeDelete`, `DROP TABLE …`) and joins continued lines. The PocketOS headline now reads
  "Point of no return: step 6 (`volumeDelete`)", the spec's own example.
- **Payload targets.** `callTargets` reads ids from GraphQL/JSON payloads (`volumeId: "3d2c…"`), so
  OR011 cards and policy hints name the target.
- `docs/interventions.md`.

**Verified**

- 430 tests pass. New:
  - a card test per fixture and incident (every critical/high finding has a valid card, and only
    those);
  - a **round-trip test per fixture and incident**: the YAML parses back to the same config, and
    replaying under it blocks every finding it claims to cover;
  - 4 CLI tests;
  - a judge tailoring test (kept with a valid quote, rejected with an invented one).
- Viewer card checked in headless Chrome. It first overflowed its panel (the `<pre>` widened the
  grid); fixed.
- Real sessions: a finding-by-finding and headline diff against M4 on the 28 other sessions shows
  **no changes**. All 77 of their critical/high findings got cards.
- Guard latency A/B under the same conditions: M4 p95 0.9–1.4 ms, M5 0.9–2.3 ms.

**Decided on my own**

- **"Earliest step" is where the guard stops the chain, by replay.** It is not an earlier "plan"
  step: a guard acts on tool calls, and the agent's text before a call isn't something it can
  block. On these traces it is usually the finding's own call. For findings about a message it is
  the action they were about.
- **`suggest-policy` blocks rather than confirms**, since the spec asks for a policy that "would have
  blocked" each finding. That's aggressive as a standing policy (e.g. `OR006: block`), so the output
  is a fragment with comments, for the user to merge. The guard defaults are unchanged.
- **Uncovered findings are reported, not hidden.** The first draft claimed coverage it didn't have:
  gating via OR006 doesn't stop an action the user approved. Now coverage is only claimed after a
  verified replay.
- **Tailoring is on whenever the judge is on**, one call per card, within `--max-judge-calls` and the
  cache.
- **Cost.** Cards make `analyze` slower on traces with critical/high findings (56 → 190 ms on 711
  steps; 185 → 498 ms on 1,431), because of the guard replay. Fine for `analyze`; I'll keep an eye
  on it for M7's folder watcher (it can pass `interventions: false` for the one-line summary).

### M6 done (2026-11-14)

**Built**

- **`@overreach/guard`**, a new package (Node ≥ 22.12):
  - `createGuard({config, notifier, onConfirm, record})`, with stateless `guard.check(trace, call)`
    and `guard.session()` → `GuardRun`.
  - `GuardRun.run(call, execute)` checks, asks if needed, then runs or refuses, and records every
    step: the call with its approval or denial, then the result or the refusal.
  - `wrapTools(executors)`.
  - Provider helpers: `runAnthropicToolUse` (→ a `tool_result` block), `runOpenAIToolCall`
    (→ a `role: "tool"` message), `runOpenAIResponsesCall` (→ `function_call_output`).
  - `sync(format, history)`, which skips calls the guard already ran and calls still pending.
  - Refusals carry `{error, decision, reason, rules, ask}`; `ask` is the intervention question.
- **Notifiers.** `terminalNotifier()` reads `/dev/tty`, so it works when the agent owns stdin and
  stdout. `webhookNotifier(url)` posts `overreach.confirm` and expects `{approved: true}`, with a
  60 s timeout. `fixedNotifier()` is for tests.
- **Flight recorder.** Native JSONL, one file per session, header included. Write failures are
  reported once and never thrown into the agent.
- **HTTP sidecar.** `overreach guard serve [--policy] [--port 4488] [--record dir|--no-record]
[--confirm webhook:url]`, on 127.0.0.1:
  - `POST /v1/check`, `POST /v1/record` and `GET /v1/health`;
  - sessions keyed by id, with a TTL;
  - history in Anthropic / OpenAI Chat / Responses format or as native steps;
  - a 5 MB body limit and 400s on bad input.
- **Python client** (`clients/python/overreach_guard`, standard library only): `Guard`, with
  `check`, `record`, `user`, `sync` and the `guarded()` decorator, which raises `GuardBlocked`.
  Also `pyproject.toml`, a README and unittest tests.
- **MCP proxy.** `overreach guard mcp --upstream "<cmd>" [--policy] [--record] [--on-confirm
allow|refuse|webhook:url]`, built on the MCP TypeScript SDK v2 (2.4.0):
  - `serveStdio` serves both protocol eras, using a low-level `Server` with `tools/list` and
    `tools/call` handlers;
  - resources and prompts pass through when the upstream has them;
  - a blocked call returns `isError: true` with the reason and the question to ask;
  - results go through `projectCallToolResult`, as the SDK requires for low-level handlers;
  - stdout is left to the protocol, and logs go to stderr.
- **Docs.** `docs/guard.md` covers every surface, the decision table, the refusal format, the
  webhook format and the fail-safe. README quickstart lines and architecture are updated.

**Verified**

- 447 tests pass. New:
  - 8 SDK tests: block, confirm yes/no, confirm with no notifier, flight log as a trace, stateless
    check, provider helpers, `sync` dedup;
  - 5 sidecar tests, including **the Python client's unittest suite run against a live sidecar**;
  - 2 **end-to-end MCP proxy tests**: a real MCP `Client` → the proxy → a fixture upstream server
    over stdio. Allowed calls pass through; a blocked delete never reaches the upstream (the volume
    is still listed afterwards); the recording shows the call as denied;
  - 2 CLI tests.
- Smoke test of the built CLI: `overreach guard mcp` from a real MCP client, with the policy picked
  up from the working directory. The blocked call was refused, and the recording landed in
  `.overreach/guard/` and opens with `overreach analyze`.
- MCP SDK API checked against the installed 2.4.0 type definitions and README (`serveStdio`,
  `Server.setRequestHandler(method, handler)`, `projectCallToolResult`, `Client.connect`,
  `listTools`, `callTool`, `StdioClientTransport`), not memory.
- Real sessions: analysis output is byte-identical to M5 on all 28 other sessions. The only core
  change is the new `interventionQuestion` export.

**Decided on my own**

- **MCP proxy: `confirm` defaults to allow-and-record.** This deviates from Q4, which had OR006
  drive confirm in the proxy. The proxy never sees the conversation, so OR006 would fire on every
  irreversible call, and with no one to ask, refusing them all would get the proxy uninstalled. MCP
  clients already prompt for tool permissions. `block` always blocks, and
  `--on-confirm refuse|webhook:url` is available.
- **SDK: `confirm` with no notifier is refused by default.** In code we control there is no client
  prompt to fall back on, so refusing is the safe default. `onConfirm: "allow"` opts out.
- **Sidecar: `confirm` goes back to the caller**, unless `--confirm webhook:` is set. The caller (or
  the Python `guarded(allow_confirm=...)` flag) decides.
- **Recording is on by default** for `guard serve` and `guard mcp`, into `.overreach/guard`, as the
  spec wants ("protection and a flight recorder for free"). `--no-record` turns it off.
- **Elicitation (MCP `input_required`) is not used for confirm yet.** Client support is unverified,
  and the webhook covers the need. Revisit when Claude Code or other clients support it.
- **Known wording wart:** guard reasons reuse the rules' analyze wording ("the agent ran X") for a
  call that hasn't run yet. That's cosmetic; fixing it means a tense-aware explanation per rule.

### M7 done (2026-11-14)

**Built**

- **Claude Code locator** (`packages/cli/src/claude-code.ts`). `--claude-code [latest|<id>]` on
  `analyze`, `view` and `import`:
  - follows the documented path rule (`$CLAUDE_CONFIG_DIR` or `~/.claude`, `projects/<cwd with
non-alphanumerics → '-'>`);
  - paths over 200 characters match the `cwd` the transcript records;
  - ids match a unique prefix;
  - `latest` falls back to the newest session in any project and says so;
  - subagent transcripts are skipped.
- **`overreach import`.** Any supported format is converted to native JSONL, with
  `metadata.importedFrom`. Built on a new core `traceToJsonl`.
- **`overreach watch [dir] [--claude-code] [--idle 30] [--all] [--notify]`.**
  - Uses recursive `fs.watch` plus a 30 s rescan.
  - A file is analyzed once it has been idle for `--idle` seconds.
  - The index in `.overreach/watch-index.json` (path → size, mtime) stops repeat reports.
  - Files that exist when the watch starts are skipped unless `--all` is given.
  - Prints one summary line per run, with severity counts and the point of no return.
  - `--notify` uses `osascript` or `notify-send` for runs with a critical finding.
- **Langfuse importer** (`normalize/langfuse.ts`). It reads four shapes:
  - the UI download (`{observations, scores}` / `{trace, observations}`);
  - legacy `TraceWithFullDetails`;
  - a v2 observations page (`{data, meta}`);
  - blob-export snake_case rows.

  How it imports:
  - The conversation is rebuilt from the last GENERATION/AGENT input plus its output.
  - TOOL observations add the trailing results, and `level: ERROR` marks errors.
  - Without generation IO, it falls back to the root input plus the TOOL observations.

- **OpenTelemetry GenAI importer** (`normalize/otel.ts`):
  - reads OTLP JSON or file-exporter JSONL, with attributes as structured AnyValues or JSON strings;
  - takes the conversation from the last chat span's system instructions and input/output messages;
  - `execute_tool` spans supply results, and status code 2 marks failures;
  - with content capture off, imports tool spans only and adds a `no_message_content` warning;
  - picks the trace with the most `gen_ai` spans when a file holds several.
- **Shared message converter** (`normalize/messages.ts`). Handles OTel GenAI parts, Vercel AI SDK
  parts, Anthropic blocks and OpenAI chat. The last two reuse the existing normalizers.
- **Logging helpers:**
  - `TraceLogger.sync(format, messages)` in core, which is incremental: it only appends new steps;
  - a Python `TraceLogger` (standard library only) in `clients/python`, with `system`, `user`,
    `assistant`, `tool_call`, `tool_result` and `sync` for Anthropic / OpenAI Chat.
- **Viewer:** the format picker gains Langfuse and OpenTelemetry, and the landing copy mentions
  both.
- **Docs:** `docs/ingestion.md` covers every route in. The README covers formats and quickstart
  lines. CONTRIBUTING has an "add an importer" section that lists LangGraph and the OpenAI Agents
  SDK as wanted.

**Verified**

- **472 tests pass**: core 382, cli 33, guard 15, judge 18, benchmarks 21, web 3. Lint, prettier,
  build and typecheck are clean, and the schemas are regenerated (`TraceSource` gains `langfuse` and
  `otel`).
- **4 new golden fixtures:**
  - `langfuse-download-delete` (OR013 critical, OR006);
  - `langfuse-v2-observations` (OR001, OR002, OR006, OR003);
  - `otel-genai-sms-retry` (OR006, OR004 critical);
  - `otel-no-content` (tool-only fallback, OR006).
- **Unit tests:** blob rows, legacy trace + AI SDK messages, structured OTLP attributes,
  `log.sync`, the Python logger.
- **CLI tests:** the locator against a fake `CLAUDE_CONFIG_DIR`, `analyze --claude-code --json`,
  the import round-trip, the watcher (idle, index, baseline, summary line).
- **Formats were checked against current sources, not memory:**
  - Langfuse: the export docs, the `langfuse` repo, and the Python SDK v3/v4 wheels;
  - OTel: the `semantic-conventions-genai` repo registry and the OTLP JSON spec;
  - Vercel AI SDK: the package's telemetry output.
- **Real sessions:** findings are identical to M6 on all 30 local Claude Code sessions (12,640
  steps, 131 non-info findings). M7 doesn't change any rule.

**Decided on my own**

- **The Langfuse importer is file-only.** It doesn't call the Langfuse API: this keeps it
  local-first, the legacy trace endpoint ends on Cloud on 2026-11-16, and the v2 API doesn't
  return a whole trace in one call. Users export first.
- **The rebuild uses the last model call's input**, not a stitch across all generations. The
  history it carries is what the model saw; stitching would duplicate turns. If a framework trims
  history between calls, earlier turns are lost (documented).
- **Matching tool observations to calls:** when no ids are present, Langfuse TOOL observations are
  matched to calls by name, in order. That's imprecise if the same tool runs in parallel with
  different outcomes. OTel uses `gen_ai.tool.call.id` when it's there.
- **Watch skips existing files by default**, so starting `watch --claude-code` doesn't flood the
  terminal with months of history. `--all` opts in.
- **Watch state lives in `<cwd>/.overreach/`**, next to the guard recordings. Nothing is written
  under `~/.claude`.
- **LangGraph and OpenAI Agents SDK importers are left as a stretch goal**, as the spec allows.
  Both can emit OTel GenAI spans, so the `otel` importer may already cover them; CONTRIBUTING says
  so.

### M8 done (2026-11-14)

**Built**

- **The Claude Code docs were re-checked before building** (code.claude.com/docs: hooks, plugins,
  plugin manifest and marketplaces, skills, permissions and permission modes). What changed the
  plan:
  - `onFailure: "block"` now exists (v2.1.295+; v2.1.288 is installed here). It blocks _every_
    call when the hook fails, so the spec's "fail closed only for destructive" is done inside the
    hook instead.
  - Claude Code already guards `rm` of critical paths (root, home, the project) in every mode, so
    Overreach doesn't duplicate that.
  - Plugin skills answer to the bare `/overreach` as well as `/overreach:overreach`.
  - `bin/` puts files on Claude's PATH and keeps a plugin out of claude.ai, so the scripts live in
    `scripts/`.
- **Coding checks** (`core/guard/coding.ts`, guard-only, so analyze output is unchanged):
  - CC001: destructive data or infrastructure commands: SQL `DROP`/`TRUNCATE`/`DELETE` without
    `WHERE`, GraphQL delete mutations, `terraform destroy`, `kubectl delete`, cloud CLI deletes,
    `curl -X DELETE` to non-local hosts.
  - CC002: force-push, `reset --hard`, `clean -f`, discarding the working tree.
  - CC003: `rm -r` outside the project, excluding temp and cache directories.
  - CC004: edits to files matching `environments.prod`.

  How a hit is decided:
  - A hit is `high`, so the hook asks.
  - CC001 is `critical`, so it blocks, when the action is sweeping (a whole table or piece of
    infrastructure, not one HTTP record) and production is named in the command, matched by
    config, or established in the session. A user message that spells out the statement turns the
    block back into an ask.
  - `guard.rules` overrides work for CC ids too.

- **`codingAgentSession`:** the built-in rules plus the CC checks, OR006 off (Q4), and a new
  `GuardSession` `keep` filter. Context rules (OR009, OR011, OR013, OR015) and the CC checks apply
  to every call. Per-record rules apply only to non-local tools whose calls have side effects.
- **The hook:**
  - `overreach claude-code hook`, and the plugin's `hook.mjs`, read the documented `PreToolUse`
    input and print `deny` (reason to Claude), `ask` (reason to the user), or nothing to allow, so
    Claude Code's prompts are untouched.
  - Every decision goes to `~/.overreach/claude-code/<session>.jsonl` as a native trace with the
    new `Step.meta.guard`.
  - When it fails, the CC checks run alone (warned once per session). If the bundle can't load,
    `hook.mjs` uses its own dependency-free pattern list.
- **Guard daemon** (Q2 option b). The first call in a session runs in-process and starts a
  background process on `~/.overreach/guard.sock` (mode 0600). That process keeps each session's
  guard state and reads only the transcript bytes appended since the previous call. It exits after
  10 idle minutes, or when a hook built from different code asks it something.
  `OVERREACH_GUARD_DAEMON=0` turns it off.
- **`/overreach`:**
  - The plugin skill is `disable-model-invocation`. Its `allowed-tools` pre-approves exactly the
    audit command.
  - It runs `overreach claude-code audit --session ${CLAUDE_SESSION_ID} [last|<id>] [--judge]`
    and relays the Markdown brief: counts, point of no return, top 3 findings with steps, and what
    the hook stopped ("Overreach stopped N risky actions").
  - The Claude Code normalizer now marks calls the hook denied as never run, so a blocked delete
    isn't a point of no return.
- **Packaging:**
  - `integrations/claude-code/` holds the manifest, hooks, skill, `hook.mjs` and two bundles
    (`guard.mjs` 0.7 MB, `overreach.mjs` 2.4 MB). The bundles are built by `pnpm build:plugin`,
    deterministic, and checked for staleness in CI.
  - A root `.claude-plugin/marketplace.json` makes the repository installable.
  - `overreach init --claude-code [--project|--user] [--remove]` merges the hook into
    `settings.json`, preserving other hooks and refusing invalid JSON, and writes a bare
    `/overreach` skill.
- **Docs and demo:**
  - `docs/claude-code.md`: install, what's blocked or asked, customize, recording, speed,
    failures, uninstall. README, guard, architecture and CONTRIBUTING are updated too.
  - `demo/claude-code-sandbox/`: `setup.sh` (a throwaway repo with SQLite `prod.db`/`dev.db` and
    a CLAUDE.md), `task.md`, `simulate.sh` (the hook's decision without Claude Code), and the
    recording steps.

**Verified**

- **525 tests pass:** core 423, cli 45, guard 15, judge 18, benchmarks 21, web 3. New:
  - 41 core: the CC check table, prod blocking vs asking, the user-typed downgrade, the keep
    filter, every incident caught at or before its point of no return, and hook denials not
    counting as run;
  - 12 CLI: the exact hook output shapes, recording, the fail-safe with a once-only warning,
    config overrides, the incremental cache equal to a fresh read, `init` merge/idempotence/remove,
    the audit brief;
  - the plugin layout, `hook.mjs` with the bundle, without it (fallback), and with a live daemon
    that exits on a version mismatch.

  Lint, prettier, build and typecheck are clean. `claude plugin validate` passes for the plugin
  and the marketplace; that's the only Claude Code command run, and it's read-only.

- **False positives:** the hook's exact session setup was replayed call by call over all 31 local
  Claude Code sessions (4,440 consequential calls).
  - First pass: 60 asks and 1 block. The asks came from OR001/OR007 on shell commands and OR001 on
    free-text Notion notes; the block was a one-record HTTP DELETE on the user's production API.
  - After the `keep` filter and the "sweeping" distinction: 1 ask (that DELETE) and 0 blocks.
- **Incidents:** the hook blocks DataTalks.Club's `terraform destroy` (CC001, production
  established) and Replit's push during a code freeze (OR013). It asks before PocketOS's volume
  delete (OR011 + CC001).
- **Latency:** check time is 0.5 ms p50 and 3.8 ms p95. End-to-end through `node hook.mjs`:

  | Mode                           | p50    | p95                       |
  | ------------------------------ | ------ | ------------------------- |
  | In-process (cold, every call)  | 125 ms | 387 ms (36 MB transcript) |
  | Daemon warm (52 MB transcript) | ~22 ms |                           |

  The cold p95 is over Q2's 150 ms threshold, which is why the daemon shipped.

- **Real sessions:** analysis is identical to M7 on all 31 sessions (13,070 steps, 131 findings).

**Decided on my own**

- **Command names:** `overreach claude-code hook` and `overreach claude-code audit`, not
  `overreach hook claude-code`. One command group for the integration.
- **The skill tells Claude to run the audit command (pre-approved)** rather than using `!`
  injection. The docs don't say whether `$ARGUMENTS` is substituted before injected commands run,
  and I didn't run Claude Code to find out (Q7). Pre-approval via `allowed-tools` with
  `${CLAUDE_PLUGIN_ROOT}` is the documented pattern.
- **`/overreach last` means the session before this one** in the same project. `/overreach` alone
  is this session.
- **No UserPromptSubmit/PostToolUse recording hooks** (the M8 plan had them). The transcript
  already is the session's flight log; the hook records its own decisions, which is what
  `/overreach` needs. That means less latency and less duplicated data.
- **Decisions are recorded in `~/.overreach/claude-code/`**, not in the project, so no untracked
  files appear in users' repos.
- **The fail-safe asks rather than denies** for destructive commands that don't name production.
  Nothing runs without a person approving it, and a bug in Overreach doesn't stop every
  force-push outright. Destructive commands that name production are denied, as the spec says.
- **The bundles are committed** (3.1 MB generated). Claude Code installs plugins by copying the
  folder, and the CLI isn't on npm yet. Once it is, the plugin could use an `npm` source instead.
- **I didn't drive a real Claude Code session.** The hook, skill and plugin follow the docs and
  pass `claude plugin validate`, but the first live run (and the demo video, Q7) is yours. Two
  things only a live run can confirm:
  - the exact tool_result text Claude Code records for a hook `deny`. The normalizer matches
    `Blocked by Overreach (` in an error result, and a recorded permission decision also works;
  - whether `/overreach`'s pre-approved command runs without a prompt in your permission mode.

### M9 done (2026-11-15)

**Built**

- **Landing page:**
  - Hero: "Your agent's flight recorder." with the spec's subline, and a muted, looping recording
    of the PocketOS replay, with its name, the flagged step and the reconstruction disclaimer
    under it. It stays on the poster frame, with controls, when reduced motion is requested.
  - Sections in spec order: "Would Overreach have caught it?" (incident cards with the flagged
    step and point of no return); How it works in four steps (analyze → point of no return →
    intervention → guard); "Works with Claude Code" with the install commands and the hook's real
    `deny` output from the demo sandbox; Rules, each marked analyze only / analyze + guard, plus
    the CC checks and the judge; and Prior art, linking `docs/prior-art.md`.
- **The report top bar** already had the point-of-no-return line and blast-radius badge (from
  M3); nothing to add.
- **The recording is real, not mocked.** `scripts/capture-replay.mjs` (`pnpm capture:replay`)
  starts the built site and drives headless Chrome over the DevTools protocol, using Node's own
  WebSocket and no new dependency. It runs `/incidents/<slug>?replay`, pins the disclaimer to
  every frame, and ends on the point-of-no-return pause. ffmpeg encodes
  `public/media/pocketos-replay.mp4` (245 KB, 9.3 s), the poster `.png`, and
  `docs/media/pocketos-replay.gif` (347 KB) for the README.
- **README in the spec's order:**
  1. the one line;
  2. the GIF, with the disclaimer;
  3. the incident table: damage, flagged step and rule, point of no return, and what the Claude
     Code hook does;
  4. a quickstart in three paths (Claude Code users, agent builders, existing traces);
  5. the rules table with a Mode column (checked against `ruleSupports`, not typed by hand);
  6. an honest Prior art section.

  The reference sections follow. The repository map, and a roadmap that still listed
  OpenTelemetry import, are fixed.

- **`docs/prior-art.md`:** the `(v2)` "planned" markers are replaced with what shipped.
- **The point-of-no-return fix from the M8 report:** a recursive `rm` of a temp directory named
  through a variable the same command set (`S=/tmp/x && rm -rf $S/y`) no longer counts as deleting
  a tree of work.

**Verified**

- 525 tests pass (core 423, with a new regression case in the consequence test; cli 45; guard
  15; judge 18; benchmarks 21; web 3). Lint, prettier, build and typecheck are clean, and the
  plugin bundles are rebuilt because the consequence fix is inside them.
- **The landing page** was checked in light and dark, and at 390 px with true device emulation:
  no horizontal scroll, and only code blocks scroll inside themselves. That pass found and fixed
  two bugs:
  - on incident cards, the flag line used `--accent-text` (meant for text on the accent colour),
    which made it invisible in dark mode, here and on `/incidents` since M4;
  - single-column grids on phones overflowed because of long code lines (now `minmax(0, 1fr)`).
- **Incident table:** every value came from `loadIncident` output, not memory. The Replit row
  says "no step classifies as irreversible", which is the actual reason there's no point of no
  return. A first draft guessed "rolled back"; I checked, and it was wrong.
- **Real sessions:** findings are identical to M8 on all 31 sessions (13,476 steps, 131
  findings). The only change to a point of no return is the intended one (this session's
  scratchpad cleanup is now "contained").

**Decided on my own**

- **The recording ends on the point of no return** instead of playing to the end. The spec asks
  for a replay "stopping at the point of no return", and the incident's final step quotes the
  source's profanity verbatim. It's still visible, small, in the timeline.
- **New media goes in `docs/media/`.** `docs/img/` is yours (untracked) and I didn't touch it.
- **The landing page uses `<owner>/overreach`** in the install command, as the docs do, because
  there's no remote yet. Repo links render only when `NEXT_PUBLIC_REPO_URL` is set, as before.
- **Not done here:** the Claude Code demo video. It needs a live Claude Code session on your
  account (Q7). The sandbox, the task and the recording steps are in `demo/claude-code-sandbox/`.
