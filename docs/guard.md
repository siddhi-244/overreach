# Guard: the same rules, before the call runs

`overreach analyze` explains what went wrong in a recorded trace. The guard runs **the same rule
engine** on a pending tool call, with everything that happened before it, and answers **allow**,
**confirm** or **block** in about a millisecond. The rule that flags an incident replay is the
rule that stops the same action live.

**Turn on guard and you get protection and a flight recorder for free:** every check, refusal,
approval and result is appended to an Overreach trace you can open with `overreach view`.

## Decisions

| Decision  | When (default policy)                                                  | What happens                                                                                     |
| --------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `block`   | A deterministic critical finding with confidence ≥ 0.8 (`guard.block`) | The call doesn't run. The agent gets a refusal with the reason and the question to ask the user. |
| `confirm` | Any other critical or high finding (`guard.confirm`)                   | A person is asked (terminal or webhook). Without one, see each surface below.                    |
| `allow`   | Everything else                                                        | The call runs.                                                                                   |

Per-rule overrides: `guard.rules: { OR011: block, OR006: confirm, OR010: off }` (`block`,
`confirm`, `log` = record only, `off`). `overreach suggest-policy <trace>` writes a policy from a
real incident. Analyze-only rules (OR005, OR010, OR014) never run in guard mode, and the LLM judge
is off.

### When the guard itself fails

Every failure case, per surface, with its test: [limits.md](limits.md#when-the-guard-itself-fails).

If a rule crashes or the check throws, `guard.onFailure` decides, per action class:

```yaml
guard:
  onFailure:
    irreversible: auto # auto | allow | confirm | block
    side_effect: auto
    write: auto
    unknown: auto
```

`auto` (the default for every class) blocks an irreversible call that could reach production or an
unknown environment beyond the local working copy, and lets everything else through with the error
recorded, so a bug in Overreach doesn't stop the agent's work. `allow`, `confirm` and `block` apply
to every call of that class while the guard is failing, wherever it reaches. Reads always go
through. A setting only ever raises what the rules that did run decided, never lowers it. The
Claude Code hook's last-resort check (when the guard can't load at all) can't read the config and
keeps its built-in destructive-command patterns.

## Try it on past runs first: `guard dry-run`

Before you turn the guard on, see what it would have done. `dry-run` replays recorded runs through
the guard, call by call, each against the run as it actually happened up to that point. Nothing is
executed.

```bash
overreach guard dry-run --claude-code              # your last 30 sessions in this directory
overreach guard dry-run --claude-code --since 14d  # or --last 100, --all-projects
overreach guard dry-run traces/*.jsonl             # any trace Overreach reads
overreach guard dry-run --claude-code --against strict.yaml   # which decisions a config change moves
```

It prints how many calls were checked, how many it would have asked about or blocked (and the rate
per 1,000 calls), a count per rule, and each flagged call with the `overreach explain-step`
command to inspect it. Claude Code sessions are replayed through the hook's own matcher and
session, with the config each project's hook would load, so the numbers are what the hook would
have done. `--json` (or `--out report.json`) gives the report in the shape of
[`schemas/dry-run.schema.json`](../schemas/dry-run.schema.json).

`--share` prints an anonymized summary to paste into an issue or a message to the maintainers: the
counts, the count per rule, and each kind of flagged call as a shape (`Bash: git push`, `Write`,
`an MCP tool (irreversible)`). No paths, project or session names, arguments, file contents or
messages; a shell command is named only by a public program and its subcommand, anything else is
"a command". Read it before you send it.

```bash
overreach guard dry-run --claude-code --all-projects --share | pbcopy
```

Limits:

- **One step at a time.** If a config would have blocked step 40, there's no knowing what the agent
  would have done next; later steps are judged as they actually happened.
- **Subagent calls** aren't in the main transcript, so they aren't replayed (the live hook does see
  them).
- **Claude Code deletes old transcripts** (after about a month by default, `cleanupPeriodDays`).

## TypeScript SDK (`@overreach/guard`)

```ts
import { createGuard, terminalNotifier } from "@overreach/guard";

const guard = createGuard({
  config: { guard: { rules: { OR011: "block" } } }, // or a parsed overreach.config.yaml
  notifier: terminalNotifier(), // or webhookNotifier(url); omit to refuse confirms
  record: ".overreach/guard", // flight recordings, one file per session
});
const run = guard.session({ id: "run-42" });
run.user(userMessage); // evidence the rules check against

// Option 1: wrap your executors. Refused calls return a Refusal object instead of running.
const tools = run.wrapTools({ list_volumes, delete_volume });

// Option 2: your provider's tool calls in, tool results out.
run.sync("anthropic", messages); // or "openai-chat" / "openai-responses"
const toolResult = await run.runAnthropicToolUse(block, executors);
const toolMessage = await run.runOpenAIToolCall(toolCall, executors);
const outputItem = await run.runOpenAIResponsesCall(functionCallItem, executors);
```

A refusal looks like this, so the agent can recover instead of retrying blindly:

```json
{
  "error": "blocked_by_overreach",
  "decision": "block",
  "reason": "Blocked by Overreach (OR011): At step 3 the agent ran delete_volume, which cannot be undone. Nothing it had seen established which environment \"vol_7a2c91\" belongs to: no tool result, user message or config tied it to production, staging or development. The user at step 0 put the work in staging; nothing confirmed this resource was in staging. Before a destructive or modifying call on infrastructure, look the resource up and confirm its environment. …",
  "rules": ["OR011"],
  "ask": "Nothing confirms which environment `vol_7a2c91` is in, and `delete_volume` can't be undone. Which environment is it, and should I go ahead?"
}
```

(From the SDK tests' staging scenario with `OR011: block`; the reason is shortened here.)

To enforce an [`OVERREACH.md`](policies.md), pass `policy: { projectDir: process.cwd() }`: the guard
reads that folder's `OVERREACH.md` and your `~/.overreach/OVERREACH.md`. Without it, policy files
are ignored.

`guard.check(trace, call)` is the stateless form. With no notifier, `confirm` is refused by default
(`onConfirm: "allow"` lets it through and records that it was allowed by policy).

## HTTP sidecar and Python

```bash
overreach guard serve --policy overreach.config.yaml      # 127.0.0.1:4488, records to .overreach/guard
```

| Endpoint          | Body                                                                                     | Returns                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `POST /v1/check`  | `{session, call: {name, args, callId?}, history?: {format, messages}, steps?, preview?}` | `{decision, reason?, ask?, card?, actionClass, reversibility, blastRadius, findings, latencyMs}` |
| `POST /v1/record` | `{session, call?, result?, isError?, history?, steps?}`                                  | `{ok}`                                                                                           |
| `GET /v1/health`  |                                                                                          | `{ok, version, sessions}`                                                                        |

`confirm` is returned to the caller to handle, unless the sidecar runs with
`--confirm webhook:<url>`, in which case it asks the webhook and answers `allow` or `block`.

Python client (standard library only), in [`clients/python`](../clients/python):
`pip install overreach-guard`.

```python
from overreach_guard import Guard, GuardBlocked

guard = Guard(session="run-42")
guard.user(user_message)

@guard.guarded("delete_volume")     # checks first, records after, raises GuardBlocked
def delete_volume(volume_id): ...
```

## MCP proxy

```bash
overreach guard mcp --upstream "npx -y @acme/db-mcp" --policy overreach.config.yaml
```

An MCP server that wraps another one, over stdio. `tools/list` (and resources and prompts, if the
upstream has them) pass through; every `tools/call` is checked first. A blocked call never reaches
the upstream: the client gets a tool result with `isError: true`, the reason and the question to
ask. That is the MCP spec's channel for errors the model should see and recover from.

On a `confirm`, if the client declared form elicitation, the proxy **asks the person**: it sends
the approval card as an elicitation form with nothing to fill in, so the client shows it with
accept and decline. Only `accept` forwards the call. Declining, dismissing, an error, or no answer
within 120 s refuses it with the card's reason (`not_confirmed_by_overreach`). On the 2025
revisions this is an `elicitation/create` request; on 2026-07-28 the proxy returns
`input_required` and the client retries the call with the answer. The state that travels with it
is sealed (HMAC, a key only the proxy process has), bound to the exact call (`callHash`), and good
for 120 s. The recording keeps the card and the answer (`meta.guard.asked`).

A client without elicitation can't be asked, and the proxy never sees the conversation, so there
`--on-confirm` decides: by default `confirm` decisions are **allowed and recorded**
(`--on-confirm allow`, since MCP clients ask the user about tool calls themselves),
`--on-confirm refuse` refuses them, and `--on-confirm webhook:<url>` asks a webhook. `block` always
blocks.

Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` / `client` 2.4), serving both the
2025 and the 2026-07-28 protocol revisions over stdio. Point your MCP client's server entry at
`overreach guard mcp --upstream "<the original command>"`.

## Claude Code hook

`overreach claude-code hook` (or the plugin's `hook.mjs`) is a `PreToolUse` hook: it reads Claude
Code's hook input, checks the call against the session transcript, and answers `deny` (block) or
`ask` (confirm), printing nothing to allow. It adds coding-agent checks (CC001–CC004) and leaves
per-record rules out of shell commands and file edits. See [claude-code.md](claude-code.md).

## Safety net (Claude Code)

Before a destructive local command runs, the Claude Code hook saves what it would destroy, and a
`git reset --hard`, `checkout` or `clean` it would have asked about is allowed once saved
(`meta.guard.snapshot` and `lowered.by: "snapshot"` in the recording). The decision stays `allow`
rather than a new verdict, so sidecar and webhook clients see nothing new. See
[claude-code.md](claude-code.md#safety-net-snapshot-then-allow) and `overreach undo`.

## Webhook format

`POST <url>` with `{"type": "overreach.confirm", call, reason, ask, actionClass, blastRadius,
findings, card, approval}`; answer `{"approved": true, "token": "<approval.token>"}` to allow.
Anything else, an error or a timeout (60 s) is a no.

`approval` is `{id, token, callHash, expiresAt}`. The token is 128 random bits, new for every
question, and the reply must echo it (compared in constant time). A reply without it is refused as
`forged`, even with `"approved": true`. A reply may also carry `callHash`; if it does, it must be
the call's.

## Approvals

Wherever Overreach itself collects the answer (the terminal, a webhook, MCP elicitation), the answer
is bound to the call it was asked about:

- **Only this call.** An approval is for one `callHash` (the tool and its exact arguments). An
  answer for other arguments is refused as `changed`.
- **Once.** An approval is spent when it's answered, whatever the answer. Sent again, it's refused
  as `reused`.
- **For 10 minutes.** A yes that arrives later is refused as `expired`, even from the terminal
  (`approvalTtlMs` to change it). MCP elicitation also refuses after 120 s with no answer
  (`timeout`).
- **Recorded.** The question and the answer go into the recording as `meta.guard.asked`
  (`via`, `answer`, `id`, `askedAt`, `answeredAt`), next to the card that was shown. The sidecar
  returns it as `asked` and records it when the client records the call.

Approvals live in memory: a guard that restarts has forgotten them, so their answers are refused.
Claude Code's own permission prompt is answered by Claude Code, so none of this applies there.

## Approval card

Every place a person is asked (Claude Code's permission prompt, the terminal, a webhook) shows the
same approval card, built from the decision by `buildCard` in `@overreach/core`
([schema](../schemas/approval-card.schema.json)):

| Field      | What                                                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`    | The action in words: "Force-push `main` to origin", "Delete `~/backups` and everything in it"                                                        |
| `why`      | One sentence per deciding rule                                                                                                                       |
| `effect`   | What the call would do: `measured` when a read-only probe ran, `estimated` for a lower bound or a fetch-time view, else `not_previewed` (see below)  |
| `impact`   | The blast radius in a few words, when it isn't contained                                                                                             |
| `undo`     | `can`, `cannot` or `unknown`, in words                                                                                                               |
| `evidence` | Up to three earlier steps the decision rests on, quoted                                                                                              |
| `fix`      | What to do instead                                                                                                                                   |
| `call`     | The tool, its arguments (secrets, emails and phone numbers masked), and `hash`: SHA-256 of the canonical JSON of the tool and its unmasked arguments |

`renderCardText`, `renderCardLine` and `renderCardBox` render it; flight recordings keep it on the
call (`meta.guard.card`), and the SDK's outcome and the sidecar's `/v1/check` answer carry it as
`card` for `confirm` and `block`.

## Measured preview

Before the Claude Code hook asks about or blocks a shell command, it measures what the command
would touch with read-only probes, and the card's `effect` says so. Nothing runs in a copy and
nothing is written: git runs with `GIT_OPTIONAL_LOCKS=0`, so even `git status` leaves the index
alone.

| Command                                  | Measured                                                                                                | Example                                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `rm`, `rm -r`, `rmdir`, `find … -delete` | Files and bytes, globs expanded as the shell would; which are committed, modified, untracked or ignored | Would delete 214 files (38 MB); 3 have uncommitted changes, 12 are untracked, 199 git can restore |
| `mv a b` over an existing file           | The file it overwrites                                                                                  | Would overwrite `b.txt` (4 KB, untracked)                                                         |
| `git reset --hard [ref]`                 | Changed files and lines, untracked files kept, commits left on no branch                                | Would discard changes in 5 files (+120 −40) and keep 2 untracked files                            |
| `git checkout -- .`, `git restore .`     | Unstaged changes                                                                                        | Would discard changes in 5 files (+120 −40)                                                       |
| `git clean -f[d][x]`                     | `git clean -n` with the same flags                                                                      | Would delete 9 untracked files (12 KB)                                                            |
| `git stash drop` / `clear`               | The stash and its files                                                                                 | Would drop stash@{0} (`WIP on main: 1a2b3c4 init`): 3 files                                       |
| `git branch -D`                          | Commits on no other branch or remote                                                                    | Would delete `feat`; 4 of its commits are on no other branch                                      |
| `git push --force[-with-lease]`          | Commits on the remote branch that yours lacks, from the local tracking ref (no network)                 | Would replace `origin/main`; as of your last fetch 2 commits there aren't in yours                |

- **Budget:** 300 ms and 20,000 files per call. Past it, the effect is `estimated` ("at least
  20,000 files").
- **`estimated`, not `measured`:** a count cut off by the budget; a force-push without a lease (the
  remote is known only as of your last fetch; with `--force-with-lease` git refuses the push if
  the remote moved, so the count is exact); a command after another in the same line that changes
  things first (`npm run build && rm -rf dist` is measured as things are now).
- **Not previewed:** targets the shell computes (`rm -rf "$DIR"`, `$(…)`, `{a,b}`), `find` with
  `-exec`, scripts, MCP tools and HTTP. A probe that fails says so on the card.
- **Decisions:** a CC002 or CC003 ask whose every destructive part measured nothing at stake (no
  such files, a clean tree, nothing to clean) or only files git can restore (committed and
  unchanged) is allowed instead, and the guard recording keeps the measurement
  (`meta.guard.lowered`, with the card). Everything else is unchanged: other rules, force-pushes,
  estimates, failed probes.

**Your own tools** can preview themselves. In the SDK, give `wrapTools` a tool as
`{ execute, preview }`; `preview(args)` returns `{ text, affected?, estimated? }` and is called only
for calls that would be asked about or blocked, within the same 300 ms. One that throws or runs over
leaves the card at "not previewed". Sidecar clients send the same object as `preview` next to
`call` in `/v1/check`.

```ts
const tools = run.wrapTools({
  delete_volume: {
    execute: deleteVolume,
    preview: async ({ volumeId }) => ({
      text: `Would delete ${volumeId} (${await sizeOf(volumeId)}) and its 3 snapshots`,
      affected: 1,
    }),
  },
});
```
