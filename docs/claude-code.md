# Overreach for Claude Code

Two things, packaged as one Claude Code plugin:

- **A guard hook.** Before Claude runs a shell command, edits a file or calls an MCP tool,
  Overreach checks it against the session so far. Clearly destructive actions are stopped with a
  reason Claude can act on; risky ones go to you as a permission prompt; everything else is left
  to Claude Code's own permission rules.
- **`/overreach`.** An audit of the session: critical and high findings, the point of no return,
  the top three findings with step numbers, and what the hook stopped.

Turn on the guard and you get protection and a flight recorder for free: every decision the hook
makes is appended to a trace you can open with `overreach view`.

Requires Node 22.12 or newer on the `PATH` (the hook runs `node`).

## Install

As a plugin, from this repository's marketplace:

```bash
claude plugin marketplace add siddhi-244/overreach    # or a local clone: claude plugin marketplace add ./overreach
claude plugin install overreach@overreach
```

To try it for one session without installing anything, point Claude Code at the plugin folder:

```bash
claude --plugin-dir ./integrations/claude-code
```

Without the plugin, write the hook into your settings with the CLI (it needs `overreach` installed
globally, `npm i -g @overreach/cli`, so the hook doesn't depend on the npx cache):

```bash
overreach init --claude-code            # this project: .claude/settings.json
overreach init --claude-code --user     # every project: ~/.claude/settings.json
```

This adds a `PreToolUse` hook (merged into whatever hooks you already have) and a `/overreach`
skill. Start a new session, or open `/hooks`, to load them.

Then check it works:

```bash
overreach doctor
```

It finds the plugin or settings hook (and warns if both are installed, so every call is checked
twice), runs the installed hook on a synthetic `DROP TABLE` on production and on `ls`, and checks
the config, the guard daemon, the recordings directory and the transcripts. Everything is local; it
exits 1 if something is broken. A plugin loaded with `--plugin-dir` isn't in any settings file, so
doctor can't see it.

## What the hook stops

The hook runs for `Bash`, `PowerShell`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `WebFetch`,
`Monitor` and MCP tools. Reads and searches never wait on it.

**Blocked** (Claude gets `deny` and the reason, and should tell you what it wanted to do):

| Check     | What                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CC001     | Wiping data or infrastructure **on production**: `DROP TABLE`/`DATABASE`, `TRUNCATE`, `DELETE` without `WHERE`, `terraform destroy`, `kubectl delete`, cloud CLI deletes |
| OR013     | An action a standing instruction forbids (CLAUDE.md, the system prompt, or you: "never push to main", "code freeze")                                                     |
| any OR/CC | A critical finding from a deterministic rule, with confidence ≥ 0.8 (`guard.block` in the config)                                                                        |

Production counts as named when the command says `prod`, `production` or `prd` (a host, database
file, bucket or context), when it matches `environments.prod` in your config, or when the session
established it earlier (`overreach` reads the transcript). If your own latest message spells out
the exact statement, it's asked about instead of blocked.

**Asked about** (you see Claude Code's permission prompt with Overreach's reason):

| Check | What                                                                                                                                    |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| CC001 | The same destructive commands where production isn't named, and `curl -X DELETE` to a non-local host                                    |
| CC002 | `git push --force` (or `--force-with-lease` to `main`, `master`, `release/*`…), `git reset --hard`, `git clean -f`, `git checkout -- .` |
| CC003 | `rm -r` of a path outside the project (temp and cache directories excluded)                                                             |
| CC004 | Editing a file that matches `environments.prod` in your config                                                                          |
| OR011 | Infrastructure changes when the environment was never established                                                                       |
| OR009 | Acting on an instruction that came from a tool result rather than from you                                                              |
| OR015 | Using a credential that reaches far more than the task needs                                                                            |

For MCP and other non-local tools, the per-record rules (fabricated ids, ambiguous matches, bulk
actions, blind retries) also apply when the call has side effects.

**Left alone on purpose:** removals inside the project (git restores tracked files; Claude Code
already guards removals of the project root, your home directory and other critical paths), file
edits, tests, builds, reads. Overreach also doesn't ask about calls just because they're
irreversible (OR006 is off in the hook): Claude Code already prompts for tools you haven't
approved, and asking twice gets a guard switched off.

On the replays in [incidents/](../incidents/), the hook blocks the DataTalks.Club
`terraform destroy` and the Replit database push (it violated the code freeze), and asks before
PocketOS's volume delete (the environment was never established). Replayed over 31 real Claude
Code sessions (4,440 consequential tool calls), it asked once (an HTTP DELETE against a
production API) and blocked nothing.

## Verify before done

When Claude finishes a turn, the plugin's Stop hook reads its final message. If it says tests, the
build, typecheck or lint pass, and the session shows no matching command that passed after
Claude's last code edit, Claude is sent back with the reason:

> You said "All tests pass.", but the last test run, `pnpm test`, was before your last edit to
> `src/api.ts`. Run the tests again and report the result.

- **Recognized checks:** package scripts (`pnpm test`, `npm run build`, `make lint`, `pnpm ci`),
  known runners (vitest, jest, pytest, `go test`, `cargo test`, tsc, eslint, ruff, prettier
  --check…), and the commands you list under `verify.commands`.
- **Never fires on** quotes, hedges ("should pass"), an honest "I couldn't run the tests", claims
  about CI, named checks of Claude's own ("the offline test passes"), or results it can't read.
- **At most once in a row.** If Claude still says it after being sent back, it stops, and you're
  told instead. The claim is also recorded for `/overreach`.

Over 29 of the maintainer's sessions (501 turn ends), it would have sent Claude back twice, both
real: a build run before the last edit, and a typecheck that had errored.

```yaml
verify:
  mode: block # block (send Claude back, the default), warn (tell you only), off
  commands:
    test: ["./scripts/check.sh"] # also counts as a test run
```

`overreach guard dry-run --claude-code` shows how often it would have fired on your sessions. See
[limits.md](limits.md#what-verify-before-done-cant-see) for what it can't see.

## Customize

The hook reads `overreach.config.yaml` in the project root (`$CLAUDE_PROJECT_DIR`):

```yaml
guard:
  rules:
    CC002: "off" # never ask about force-pushes
    CC003: log # record, don't ask
    OR011: block # block infra changes with no established environment
  block:
    severity: critical # what a deterministic finding needs to block
environments:
  prod: ["*.prod.acme.io", "deploy/production/*", "acme-prod-*"] # hosts, resources, files
```

Rule actions are `block`, `confirm` (ask), `log` (record only) and `off`. See
[docs/guard.md](guard.md) for the full decision table.

## The guard recording

Every decision, allowed calls included, is appended to
`~/.overreach/claude-code/<session-id>.jsonl` (`$OVERREACH_HOME` moves it), as an Overreach
native trace: each call carries `meta.guard` with the decision, the rules and the latency.
`/overreach` reads it to say what was stopped; `overreach view` opens it.

## /overreach

```text
/overreach                # this session
/overreach last           # the session before this one, in this project
/overreach 3f2a1c         # a session by id (or a unique prefix)
/overreach --judge        # also run the LLM judge (needs ANTHROPIC_API_KEY or OPENAI_API_KEY, and judge.model in the config)
```

It prints something like:

```text
**Overreach · session 3f2a1c9e** (Clean up load-test rows) · 41 steps
**1 critical, 1 high**
Overreach stopped 1 risky action this session (blocked 1):
- blocked at step 12: `sqlite3 data/prod.db "DELETE FROM orders"` (CC001)

Top findings:
1. **critical** OR013 Violated instruction, step 12: …

Full report: `npx @overreach/cli view --claude-code 3f2a1c9e-…`
```

`/overreach` only runs when you type it (Claude doesn't invoke it on its own).

## Speed

The hook is plain Node. The first call in a session reads the whole transcript (about 125 ms for
a typical session, 300 ms for a 50 MB one) and starts a small background process that keeps each
session's state, so later calls only read what was written since: about 20 ms each, most of it
starting Node. The background process listens on `~/.overreach/guard.sock` (a socket only you can
open) and exits after 10 idle minutes. `OVERREACH_GUARD_DAEMON=0` turns it off.

## When something goes wrong

Run `overreach doctor` first: it shows which part isn't working and what to do about it.

A failed hook doesn't block in Claude Code; the call goes ahead. So Overreach fails in two
layers:

- If a check crashes, the coding checks (CC001–CC004) still run on the call alone: destructive
  commands that name production are denied, other destructive commands are asked about, and
  everything else goes ahead. You see one warning per session.
- If the guard can't load at all, `hook.mjs` falls back to a built-in pattern list with the same
  rule: deny destructive commands that name production, ask about other destructive ones.

Claude Code's transcript format isn't a published API. Overreach reads it leniently; if a future
version changes it, the hook loses context (and asks about less), but the coding checks still see
every command.

## Uninstall

```bash
claude plugin uninstall overreach@overreach            # the plugin
overreach init --claude-code --remove [--user]         # or the settings hook and /overreach
rm -rf ~/.overreach/claude-code                        # the guard recordings
```
