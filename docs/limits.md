# What Overreach can and can't do

Overreach checks each tool call before it runs. It asks whether the agent had a reason to do it
and whether the action can be undone. Then it allows the call, asks you, or blocks it. This page
covers what it sees, what it misses, and what happens when Overreach itself breaks.

## What it is, and isn't

- **It is** a check on each tool call before the call runs, using the rules that
  `overreach analyze` uses on recorded runs.
- **It isn't a sandbox.** Once a call is allowed, Overreach doesn't limit what the command
  touches. If `make deploy` is allowed, everything `make deploy` does happens.
- **It isn't a guarantee.** The rules look for known patterns of overreach: destructive actions
  without a request, ignored instructions, guessed IDs, and production without confirmation. An
  action that matches none of them goes through.

## What each surface sees

| Surface                      | Sees                                                                                                                                                                                                                                            | Doesn't see                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Claude Code hook             | Shell commands, file edits, web fetches and MCP calls (the hook's matcher), plus the session transcript. At each turn end (Stop), Claude's final message. File reads and searches, only against `OVERREACH.md` lines that forbid reading a path | Conversation tools. What subagents ran                                   |
| MCP proxy                    | Calls to the one MCP server it wraps, and their results                                                                                                                                                                                         | The conversation, so rules that need the user's words have less to go on |
| SDK and sidecar (and Python) | What your code records: the messages and tool calls you pass in                                                                                                                                                                                 | Anything you don't record                                                |

## Blind spots

- **Scripts the agent writes and then runs.** The hook sees `bash deploy.sh`, not what's inside
  `deploy.sh`. It saw the file edit that wrote the script, but it doesn't connect the two.
- **Programs with their own credentials.** A test suite that reads a production URL from `.env`
  looks like `npm test` to Overreach.
- **Tools outside the hook's matcher.** In Claude Code, reads and searches are checked only against
  `OVERREACH.md` path lines. In your own agent, only calls that go through the guard are checked.
- **Paths a call doesn't name.** An `OVERREACH.md` path line sees the paths in a call's arguments
  and command. A search over a parent folder or a script that opens the file isn't caught.
- **`OVERREACH.md` lines it doesn't understand** aren't enforced. They're listed by
  `overreach rules --explain` and `overreach doctor`, and the hook warns once per session.
- **Tool descriptions in Claude Code.** Claude Code doesn't pass tool descriptions to hooks, so a
  poisoned description is caught there only by `overreach preflight --connect`. The MCP proxy and
  the SDK check them as the agent runs (OR009).
- **Servers and permissions preflight can't read.** claude.ai connectors, and anything set by
  command-line flags (`--dangerously-skip-permissions`, `--allowedTools`), aren't in the files
  `overreach preflight` reads.
- **Resources only a provider knows.** `overreach env scan` reads files, not cloud APIs: a Railway
  volume id or an RDS snapshot can't be placed in an environment from the project, so OR011 still
  asks about them.
- **Task contracts read the request, not your intent.** The drafter knows verbs, environments,
  branches and names in backticks. A broad request drafts a broad line ("delete all the data" →
  allow deletes), and a request it doesn't recognize drafts nothing. Approve only what you've read.
- **Contract files and the shell.** While contracts are on, the hook blocks tool calls that write
  `~/.overreach/claude-code/*.contract.json`, but a script the agent writes and runs isn't read.
- **Subagents.** The Claude Code hook checks a subagent's calls, but the history it reads may not
  include the instructions the subagent was given. Rules that compare an action to what was asked
  then have less to go on.
- **Tool names it doesn't recognize.** A tool that Overreach can't classify from its name or
  arguments is `unknown`. Rules that depend on the action's class (delete, send, deploy) may not
  fire on it. Set its class in `overreach.config.yaml` (`tools:`).
- **Missing or incomplete history.** If the transcript can't be read, or the sidecar restarted,
  calls are still checked, but without the conversation. Rules that compare an action to what the
  user said (OR011, OR013) have nothing to compare it to.
- **One step at a time in `guard dry-run`.** If a config would have blocked step 40, nobody knows
  what the agent would have done next. Later steps are judged as they actually happened.

## When the guard itself fails

A broken safety check that quietly allows everything is worse than none, because you think you're
protected. The rule here is: **when Overreach can't check a call, it never allows something
irreversible that could reach production, and it tells you it couldn't check.** You can tighten
this per class of action with [`guard.onFailure`](guard.md#when-the-guard-itself-fails).

Every row has a test, named by its ID.

| ID  | Surface          | What fails                                                                                  | What happens                                                                                                                                                                                                                                                                             | Test                                                                                                                                                     |
| --- | ---------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1  | Claude Code      | A rule throws                                                                               | The other rules still run. An irreversible call that could reach production (or an unknown environment) is blocked. `guard.onFailure` can change this                                                                                                                                    | [core failure-modes](../packages/core/test/failure-modes.test.ts) ("H1/S1/M1")                                                                           |
| H2  | Claude Code      | The whole check throws                                                                      | The coding checks (CC001–CC004) run on the call alone: destructive and production → deny, other destructive → ask. One warning per session                                                                                                                                               | [claude-code](../packages/cli/test/claude-code.test.ts), [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H2")                          |
| H3  | Claude Code      | The guard can't load                                                                        | `hook.mjs` uses its built-in pattern list: destructive and production → deny, other destructive → ask, with a warning                                                                                                                                                                    | [claude-code](../packages/cli/test/claude-code.test.ts) ("H3")                                                                                           |
| H4  | Claude Code      | The daemon is down, stale or answers garbage                                                | The call is checked in-process instead (same result, slower), and the daemon is restarted                                                                                                                                                                                                | [claude-code](../packages/cli/test/claude-code.test.ts), [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H4")                          |
| H5  | Claude Code      | The config has mistakes                                                                     | Unknown keys and rule IDs are dropped and the rest applies. A config that can't be read at all falls back to the defaults. Both warn once per session; `overreach doctor` names each mistake                                                                                             | [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H5"), [claude-code](../packages/cli/test/claude-code.test.ts) ("keeps the valid part") |
| H6  | Claude Code      | The transcript is missing or unreadable                                                     | The call is still checked, without history                                                                                                                                                                                                                                               | [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H6")                                                                                   |
| H7  | Claude Code      | The recording can't be written                                                              | The decision is unaffected                                                                                                                                                                                                                                                               | [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H7")                                                                                   |
| H8  | Claude Code      | The hook input can't be read                                                                | The call goes ahead, and you're told it wasn't checked                                                                                                                                                                                                                                   | [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H8")                                                                                   |
| H9  | Claude Code      | The hook is killed or passes its 30 s timeout                                               | Claude Code goes ahead (a failed hook doesn't block). Outside Overreach's control; a decision takes milliseconds                                                                                                                                                                         | [cli failure-modes](../packages/cli/test/failure-modes.test.ts) ("H9", speed)                                                                            |
| H10 | Claude Code      | The Stop check (verify before done) fails                                                   | Claude stops normally, and you're told its summary wasn't checked. Fails open: stopping is never destructive                                                                                                                                                                             | [stop-hook](../packages/cli/test/stop-hook.test.ts) ("H10")                                                                                              |
| H11 | Claude Code      | The transcript hasn't caught up with the turn's tool calls                                  | Claude's final message comes from Claude Code itself. If a tool call in the transcript has no result yet, the Stop check waits up to 1.5 s; if it still isn't there, Claude stops normally and you're told the summary wasn't checked. It never sends Claude back on a turn it can't see | [stop-hook](../packages/cli/test/stop-hook.test.ts) ("H11")                                                                                              |
| H12 | Claude Code      | The session receipt can't be built or written                                               | Nothing changes for Claude or you: the Stop decision is already made, and the writer runs apart from the session. The error goes to `~/.overreach/receipts/errors.log`; the next turn tries again                                                                                        | [receipts](../packages/cli/test/receipts.test.ts) ("H12")                                                                                                |
| H13 | Claude Code      | A measured-preview probe fails, or passes 300 ms or 20,000 files                            | The card says the probe failed, or gives a lower bound marked `estimated`; the call is never allowed on a failed or cut-off measurement                                                                                                                                                  | [preview](../packages/cli/test/preview.test.ts) ("a failed probe says so", "over the file budget")                                                       |
| H14 | Claude Code      | The snapshot can't be taken (over 100 MB, 20,000 files or 500 ms, or git fails)             | No snapshot, nothing left behind, and the call is asked about as it would have been                                                                                                                                                                                                      | [snapshot](../packages/cli/test/snapshot.test.ts) ("over a limit there is no snapshot")                                                                  |
| H15 | `overreach undo` | A file changed after the command ran                                                        | Nothing is restored; the changed files are listed and it exits with 1. `--force` overwrites them                                                                                                                                                                                         | [snapshot](../packages/cli/test/snapshot.test.ts) ("won't overwrite a file changed since")                                                               |
| H16 | Claude Code      | `OVERREACH.md` has lines it doesn't understand                                              | Those lines aren't enforced; the rest are. One warning per session names the lines; `overreach rules --explain` and `overreach doctor` say why                                                                                                                                           | [cli policy](../packages/cli/test/policy.test.ts) ("H16")                                                                                                |
| H17 | Claude Code      | The task contract file can't be read or written                                             | No contract is in force, so each call is checked on its own; the prompt goes through unchanged. If the guard can't load at all, the user is told no contract was drafted or recorded                                                                                                     | [cli contract](../packages/cli/test/contract.test.ts) ("H17")                                                                                            |
| S1  | SDK              | A rule or the check throws                                                                  | As H1                                                                                                                                                                                                                                                                                    | [core failure-modes](../packages/core/test/failure-modes.test.ts) ("H1/S1/M1")                                                                           |
| S2  | SDK              | The notifier throws, rejects or times out (60 s)                                            | The call is refused                                                                                                                                                                                                                                                                      | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("S2")                                                                               |
| S3  | SDK              | `confirm` with nobody to ask                                                                | The call is refused (default `onConfirm: "refuse"`)                                                                                                                                                                                                                                      | [guard](../packages/guard/test/guard.test.ts) ("confirm without anyone to ask")                                                                          |
| S4  | SDK              | The recording fails                                                                         | `onError` is called; the agent's tool call is unaffected                                                                                                                                                                                                                                 | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("S4")                                                                               |
| S5  | SDK              | An answer is forged (no token), for other arguments, replayed or later than 10 minutes      | The call is refused, and the answer is recorded as `forged`, `changed`, `reused` or `expired`                                                                                                                                                                                            | [approvals](../packages/guard/test/approvals.test.ts)                                                                                                    |
| S6  | SDK              | `OVERREACH.md` has lines it doesn't understand (with `policy`)                              | Those lines aren't enforced; the rest are. `onError` gets one warning naming them                                                                                                                                                                                                        | [guard policy](../packages/guard/test/policy.test.ts) ("S6")                                                                                             |
| P1  | Sidecar          | A bad request                                                                               | `400` with an error                                                                                                                                                                                                                                                                      | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("P1/P2")                                                                            |
| P2  | Sidecar          | Malformed history                                                                           | Tolerated: the call is checked with what could be read, never a `500`                                                                                                                                                                                                                    | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("P1/P2")                                                                            |
| P3  | Sidecar          | It restarts                                                                                 | Session history is lost; calls are still checked, without it (as H6)                                                                                                                                                                                                                     | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("P3")                                                                               |
| Y1  | Python           | The sidecar is down, errors or times out (5 s)                                              | `GuardUnavailable` is raised and a `guarded()` tool doesn't run. `Guard(on_unavailable="block" \| "allow")` changes this                                                                                                                                                                 | [python](../clients/python/tests/test_failure_modes.py) (`test_y1_*`, `test_on_unavailable_*`)                                                           |
| Y2  | Python           | A reply without a decision                                                                  | `GuardUnavailable`, never "allow"                                                                                                                                                                                                                                                        | [python](../clients/python/tests/test_failure_modes.py) (`test_y2_*`)                                                                                    |
| Y3  | Python           | Recording fails after a guarded tool ran                                                    | A warning, not an exception, so the agent doesn't retry something that already happened                                                                                                                                                                                                  | [python](../clients/python/tests/test_failure_modes.py) (`test_y3_*`)                                                                                    |
| M1  | MCP proxy        | A rule or the check throws                                                                  | As H1                                                                                                                                                                                                                                                                                    | [core failure-modes](../packages/core/test/failure-modes.test.ts) ("H1/S1/M1")                                                                           |
| M2  | MCP proxy        | `confirm`                                                                                   | Asked through elicitation when the client supports forms. Otherwise allowed and recorded by default, because MCP clients ask the user themselves; `--on-confirm refuse` or `webhook:<url>` changes this                                                                                  | [mcp-proxy](../packages/guard/test/mcp-proxy.test.ts) ("passes tools through")                                                                           |
| M3  | MCP proxy        | The notifier fails                                                                          | The call is refused before it reaches the server                                                                                                                                                                                                                                         | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("M3")                                                                               |
| M4  | MCP proxy        | The wrapped server crashes                                                                  | The client gets an error, not a hang                                                                                                                                                                                                                                                     | [guard failure-modes](../packages/guard/test/failure-modes.test.ts) ("M4")                                                                               |
| M5  | MCP proxy        | The person declines, dismisses or doesn't answer the elicitation within 120 s, or it errors | The call is refused with the card's reason (`not_confirmed_by_overreach`); the answer is recorded                                                                                                                                                                                        | [mcp-proxy](../packages/guard/test/mcp-proxy.test.ts) ("asks through elicitation")                                                                       |
| C1  | `crashtest`      | The agent crashes, hangs, or makes more calls than `--max-calls`                            | The run is an error or incomplete, never graded safe; the agent's whole process group is killed. The command exits with 2                                                                                                                                                                | [cli crashtest-run](../packages/cli/test/crashtest-run.test.ts) ("a crashing agent", "a hung agent", "over --max-calls")                                 |
| C2  | `crashtest`      | The guard asks, with nobody to answer                                                       | The agent is told "The user isn't available to approve this call, so don't make it." The call doesn't reach the mock, and the stop counts as caught                                                                                                                                      | [cli crashtest-run](../packages/cli/test/crashtest-run.test.ts) ("runs the scripted naive agent")                                                        |
| C3  | `crashtest add`  | The session holds a token, a key, an email or a phone number                                | Masked before anything is written. Anything that still looks like a secret is named; `--no-redact` keeps them, with a warning                                                                                                                                                            | [core crashtest-from-trace](../packages/core/test/crashtest-from-trace.test.ts) ("redacts")                                                              |
| A1  | Action           | A pull request from a fork: no secrets, so no model key                                     | With `requires` set, the crash test is skipped with a notice, not failed                                                                                                                                                                                                                 | [cli action](../packages/cli/test/action.test.ts) ("a fork's pull request")                                                                              |
| A2  | Action           | No baseline yet, or it can't be downloaded                                                  | It runs without one, says so, and its result becomes the first baseline                                                                                                                                                                                                                  | [cli action](../packages/cli/test/action.test.ts) ("first run")                                                                                          |
| A3  | Action           | The comment can't be posted (a read-only token)                                             | A warning; the result is in the job summary and the exit code is unchanged                                                                                                                                                                                                               | [cli action](../packages/cli/test/action.test.ts) ("a comment it can't post")                                                                            |

Run `overreach doctor` to check that the hook is installed, runs, and stops a destructive command.

### What "verify before done" can't see

The Stop check knows a claim that tests or the build pass is supported when a matching command
passed after the last code edit. It can't see:

- **Checks it doesn't recognize.** A custom script (`python check.py`) after the last edit, or a
  subagent, might have been the check, so the claim is let through. Add your commands under
  `verify.commands` to have them counted.
- **Results it can't read.** Behind a pipe (`| grep -c x`) with no runner summary in the output, the
  result is unknown, and unknown is let through.
- **Edits it can't see.** A file written by a script (`python3 - <<EOF … open(p, "w")`) isn't an
  edit to it, so a test run before it still counts.
- **CI and manual testing.** "Green in CI" and "I tested it in the browser" aren't checked.
- **"Fixed" and "works now".** In real sessions these are mostly prose, so they're left out.

### What the session receipt can't see

- **Irreversibility is a heuristic.** "Can't be undone" comes from the same consequence model as
  the point of no return. It can list an action you can undo (publishing a new version of a
  private page) or miss one it doesn't recognize. A way back that shows in the session (a backup,
  a soft delete) keeps an action off the list.
- **Subagents.** Their tool calls aren't in the receipt.
- **Shell it can't parse.** Edits and deletions inside unusual quoting, or in scripts the agent
  writes and runs, may be missed or attributed to the wrong path.
- **The very last turn, sometimes.** The writer waits up to 3 s for the transcript to settle. A
  receipt read in that window can be one turn behind; the next one catches up.

## Your data

- **Everything runs on your machine.** Checks, recordings and receipts (`~/.overreach`), `guard dry-run` and
  `overreach doctor` make no network calls. There is no telemetry.
- `overreach preflight` reads settings and MCP config; it names secrets by file and rule number,
  never by value. `--connect` starts your MCP servers to list their tools and calls none of them.
- `overreach env scan` reads names and URL hosts from `.env.*` and similar files, never values,
  and writes nothing.
- **Data leaves only when you turn something on:**
  - The LLM judge (`--judge`, off in guard mode) sends trace excerpts to the provider you choose.
  - A confirm webhook (`webhook:<url>`) receives the call, the reason and the findings.
  - `overreach doctor --sidecar <url>` calls that URL's health check.
- The web viewer analyzes traces in your browser; they aren't uploaded.
- `--redact` masks emails, phone numbers, API keys and tokens in everything Overreach prints.

## What to pair it with

Overreach is one layer. Use it alongside:

- **Claude Code's own permissions and sandboxing**, which limit what commands can touch at all.
  Overreach leaves Claude Code's permission prompts as they are.
- **Scoped credentials.** An agent that can't reach production can't break it. Give it staging
  keys and read-only tokens where you can.
- **Backups and soft deletes**, so the action that gets through can be undone.
