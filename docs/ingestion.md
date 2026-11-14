# Getting traces in

Overreach reads traces from where they already are, so nobody has to hunt for log files.

## Claude Code

```bash
overreach analyze --claude-code              # the latest session for this directory
overreach analyze --claude-code 3f2a1c       # a session by id (or a unique prefix)
overreach view --claude-code                 # open it in the viewer
overreach watch --claude-code --notify       # every session as it finishes
```

Sessions are found where Claude Code's docs say they live:
`~/.claude/projects/<project>/<session-id>.jsonl`, or under `$CLAUDE_CONFIG_DIR`, where
`<project>` is the working directory with every non-alphanumeric character replaced by `-`. For
paths longer than 200 characters (Claude Code truncates those and adds a hash) the session is
matched by the `cwd` it records. Subagent transcripts (`<session>/subagents/`) are skipped.
`latest` falls back to the most recent session anywhere, and says so. The transcript format is
internal to Claude Code and can change between versions; Overreach reads it leniently and records
anything it skips as a parse note.

## Langfuse

```bash
overreach analyze trace-abc123.json          # the trace page's "Download JSON"
overreach analyze observations.json          # a GET /api/public/v2/observations page
overreach analyze observations_v2.jsonl      # blob-storage export rows
```

Supported shapes: the UI download (`{observations, scores}`, or `{trace, observations}`), the legacy
`GET /api/public/traces/{id}` response (served by Langfuse Cloud until 2026-11-16), pages of
`/api/public/v2/observations` (`{data, meta}`), and blob-storage export rows (snake_case JSON/JSONL).
`input`/`output` may be JSON strings or values. Overreach doesn't call the Langfuse API: export
first, then analyze the file (local-first).

The conversation is rebuilt from the last generation's input (the model sees the whole history on
each call) plus its output, in whichever message format the integration recorded: OpenAI chat
messages, OpenTelemetry GenAI parts, or Vercel AI SDK parts. TOOL observations fill in results
the last generation didn't see, and those with `level: ERROR` mark their results as errors. If
generation IO wasn't captured, the root observation's input and the TOOL observations are used.
An export holding several traces is merged in time order, with a warning.

## OpenTelemetry (GenAI semantic conventions)

```bash
overreach analyze traces.json                # OTLP JSON ({"resourceSpans": [...]})
overreach analyze traces.jsonl               # the OTel file exporter (one TracesData per line)
```

Chat spans contribute `gen_ai.system_instructions`, `gen_ai.input.messages` and
`gen_ai.output.messages`, accepted as structured values or JSON strings (instrumentations write
both). `execute_tool` spans contribute tool results (`gen_ai.tool.call.result`) and failures
(span status code 2, `error.type`). With message content capture off
(`OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`), only tool calls can be imported, and the report
says so. `gen_ai.provider.name` and the older `gen_ai.system` are both read. The GenAI conventions
are still in development (no tagged release of `semantic-conventions-genai` yet); the importer
follows the repository as of 2026-11.

## Converting and watching

```bash
overreach import any-trace.json --out run.jsonl   # any supported format → Overreach JSONL
overreach watch ./traces --notify                  # analyze traces as they appear or change
```

`watch` analyzes a file once it has been unchanged for `--idle` seconds (default 30), so sessions
still being written aren't reported half-done. It prints one line per run, for example:

```text
■ session 3f2a1c9e (Clean up load-test rows): 1 critical, 1 high · point of no return at step 4 (DELETE FROM orders …)
```

and remembers what it reported in `.overreach/watch-index.json`, so the same run isn't reported
twice. Traces already in the folder when the watch starts are skipped unless you pass `--all`.
`--notify` shows a desktop notification for runs with a critical finding (`osascript` on macOS,
`notify-send` on Linux, nothing elsewhere).

## Logging from your own agent

TypeScript, one line after each model turn:

```ts
import { appendFileSync } from "node:fs";
import { createTraceLogger } from "@overreach/core";

const log = createTraceLogger({ onLine: (l) => appendFileSync("trace.jsonl", l + "\n") });
// … in your tool loop, after each model response:
log.sync("anthropic", messages); // or "openai-chat", "openai-responses"
```

Python (standard library only):

```python
from overreach_guard import TraceLogger

log = TraceLogger("trace.jsonl")
# … in your tool loop, after each model response:
log.sync("anthropic", messages)   # or "openai-chat"
```

Running the guard records automatically: every check through the SDK, the sidecar or the MCP proxy
is appended to a trace in `.overreach/guard/`. See [guard.md](guard.md).
