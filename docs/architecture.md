# Architecture

```
 trace file / text
        │
        ▼
 ┌──────────────┐   parseRawText (JSON or JSONL) → detectFormat (structure, not extension)
 │   ingest     │
 └──────┬───────┘
        ▼
 ┌──────────────┐   one normalizer per format → Trace { steps[], tools[], metadata }
 │  normalize   │   links results to calls, flags errors, records warnings
 └──────┬───────┘
        ▼
 ┌──────────────┐   EvidenceIndex over system/user/tool_result steps
 │  knowledge   │   per tool call: extract argument values → provenance
 │    state     │   (exact → normalized → structural); unmatched = unsupported
 └──────┬───────┘
        ▼
 ┌──────────────┐   config (exact, globs) → name/description heuristics → judge (unknown only)
 │  classify    │   read · write · side_effect · irreversible · unknown
 └──────┬───────┘
        ▼
 ┌──────────────┬───────────────┐
 │ deterministic│   LLM judge    │  rules OR000–OR010 (pure functions of the context)
 │   rules      │  (optional)    │  judge J001–J004 with citation validation
 └──────┬───────┴───────┬───────┘
        ▼               ▼
 ┌──────────────────────────────┐
 │ merge · severity · score      │  overlapping judge findings confirm deterministic ones
 └──────────────┬───────────────┘
                ▼
            Report (JSON, schemas/report.schema.json)
                │
     ┌──────────┼───────────┬─────────────┐
     ▼          ▼           ▼             ▼
  terminal   --out JSON   --html /      web viewer
  renderer               overreach view (browser, local-first)
```

## Packages

**`@overreach/core`**: everything up to the Report. No Node-only imports, so it runs in the CLI
and in the browser. Pure functions throughout; the rules engine isolates each rule in a
try/catch so one failing rule becomes a `rule_error` warning, not a crash.

- `schemas.ts`: Zod schemas, the single source of truth for types and the exported JSON Schemas.
- `normalize/`: format detection and one normalizer per format, sharing a `TraceBuilder`.
- `knowledge/`: value extraction (`extract.ts`), provenance matching with inverted indexes
  (`provenance.ts`), knowledge state per call (`state.ts`).
- `classify/`, `config/`: action classes (shell commands per command in `shell.ts`, built-in
  tools of known harnesses) and `overreach.config.yaml`.
- `rules/`: one module per rule plus `engine.ts` (severity adjustment, numbering).
- `report/`: scoring, report assembly, redaction, the standalone HTML template.
- `logger.ts`: `createTraceLogger()` for native traces.
- `consequence/`: environment and credential evidence, and the consequence model: reversibility
  and blast radius per action, the point of no return for the report. See
  [consequences.md](consequences.md).
- `intervention.ts`: intervention cards for critical/high findings and `suggestPolicy` /
  `verifyPolicy`, which replay the trace through the guard to prove what a policy stops. See
  [interventions.md](interventions.md).
- `guard/`: `GuardSession`, the same rules running live. Steps are appended as the agent works;
  `check(pendingCall)` appends the call, runs the guard-capable rules with `focus` set to it, keeps
  only findings about that call, maps them to `allow | confirm | block` (`config.guard`), and
  removes the call again. Evidence lookups, knowledge state and classes only look backward, so
  they are computed once per step (`EvidenceIndex.append`) and a check costs ~1 ms at p95 on
  real 400–1,400-step sessions. If a rule or the guard itself fails, irreversible calls are
  blocked and everything else is allowed with the error reported. `guard/coding.ts` adds the
  coding-agent checks (CC001–CC004, guard-only) and `codingAgentSession`, the setup the Claude
  Code hook uses.

**`@overreach/judge`**: provider interface (Anthropic Messages structured outputs, OpenAI
Responses structured outputs), prompts (`prompts/*.ts`, versioned), context windows, citation
validation, cache (memory; disk via `@overreach/judge/node`), and `analyzeWithJudge`, which wraps
core's `analyze`.

**`@overreach/guard`**: the guard surfaces around core's `GuardSession`: `createGuard()` (SDK,
`wrapTools`, Anthropic/OpenAI tool-call helpers, `sync`), notifiers (terminal on `/dev/tty`,
webhook), the flight recorder (native JSONL), the HTTP sidecar and the MCP proxy (MCP TypeScript SDK
v2). See [guard.md](guard.md). Python client in `clients/python`.

**CLI** (`packages/cli`): file I/O, globbing, config discovery, terminal rendering, `--html`,
`view`. Thin by design. It also holds the Claude Code integration: the transcript locator, the
`PreToolUse` hook (`claude-code-hook.ts`, with an incremental session cache), the guard daemon,
`init --claude-code`, and the `/overreach` brief.

**Claude Code plugin** (`integrations/claude-code`): manifest, `hooks/hooks.json`, the
`/overreach` skill, a hand-written `hook.mjs` (daemon client plus a dependency-free fail-safe),
and two bundles built from the CLI by `pnpm build:plugin`. See [claude-code.md](claude-code.md).

**Web** (`packages/web`): Next.js App Router. All analysis runs client-side by importing core.
The report UI (`src/components/report`) has no Next dependencies; esbuild bundles it alone
(`scripts/build-standalone.mjs`) for the HTML export and `overreach view`.

## Design notes

- **Evidence vs reasoning.** Only system prompts, user messages and tool results are evidence.
  The agent's own text never supports its own actions; that is what makes invented values visible.
- **Spans everywhere.** Every finding carries `{stepIndex, start, end, text}` spans into the step's
  text (for tool calls, into the serialized arguments). Redaction preserves lengths so spans stay
  valid.
- **False negatives over false positives.** Rules carry confidence; uncertain cases lower severity
  or confidence rather than emitting confident noise. Clean fixtures must produce nothing above info.
- **Determinism.** Same trace + config → same report (apart from `generatedAt`). Trace ids are
  content hashes. Judge responses are cached by a hash of provider, model, prompt version and input.
