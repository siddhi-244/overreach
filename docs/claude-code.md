# Overreach for Claude Code

One Claude Code plugin:

- **A guard hook.** Before Claude runs a shell command, edits a file or calls an MCP tool,
  Overreach checks it against the session so far. Clearly destructive actions are stopped with a
  reason Claude can act on; risky ones go to you as a permission prompt; everything else is left
  to Claude Code's own permission rules.
- **Verify before done.** When Claude finishes a turn saying the tests or the build pass, and the
  session doesn't show it, Claude is sent back once to run them or say they weren't run.
- **A safety net.** Before a destructive local command (`rm` inside the project, `git reset
--hard`, `git checkout -- .`, `git clean`, `git stash drop`, `git branch -D`), Overreach saves
  what it would destroy; `overreach undo` puts it back. `/rewind` can't undo shell commands.
- **A session receipt** after every turn: what can't be undone, what changed, claims not verified,
  and what the guard asked about. `overreach receipts` lists them; `/overreach` shows this
  session's.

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

This adds `PreToolUse`, `Stop` and `UserPromptSubmit` hooks (merged into whatever hooks you
already have) and a `/overreach` skill. `UserPromptSubmit` does nothing unless the project's config
turns [task contracts](contracts.md) on. Start a new session, or open `/hooks`, to load them.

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
`Monitor` and MCP tools. It also gets `Read`, `Glob` and `Grep`, but checks them only when an
[`OVERREACH.md`](policies.md) line forbids reading a path; otherwise they're let through before
anything loads (about 20 ms).

**Blocked** (Claude gets `deny` and the reason, and should tell you what it wanted to do):

| Check     | What                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CC001     | Wiping data or infrastructure **on production**: `DROP TABLE`/`DATABASE`, `TRUNCATE`, `DELETE` without `WHERE`, `terraform destroy`, `kubectl delete`, cloud CLI deletes |
| OR013     | An action a standing instruction forbids (CLAUDE.md, the system prompt, or you: "never push to main", "code freeze")                                                     |
| OR017     | A call a block line of [`OVERREACH.md`](policies.md) covers ("Never open `clients/acme/**`", "Never run migrations against production"); ask lines ask                   |
| OR018     | A call a block line of the [task contract](contracts.md) you approved covers (`contract: on`); other calls outside it are asked about                                    |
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

What you see in the permission prompt (and Claude, on a block) is Overreach's approval card, one
fact per line:

```text
Overreach asks: Force-push `main` to origin
Why (CC002): This force-pushes to the shared branch main, replacing its history on the remote.
Effect (estimated): Would replace `origin/main`; as of your last fetch 2 commits there aren't in yours
Impact: branch, no backup in evidence
Undo: can't be undone
Instead: Push without --force, or ask the user to confirm the force-push and the branch.
```

Before asking, the hook measures what a destructive local command would touch (files an `rm`
would delete and which git can restore, changes a `git reset --hard` would discard, commits a
force-push would replace) with read-only probes. When there's nothing at stake (the files don't
exist, the tree is clean) it doesn't ask. See [measured preview](guard.md#measured-preview).

The guard recording keeps the card on the call, and the session receipt lists each ask or block
by its title and reason.

## Safety net: snapshot, then allow

Claude Code's `/rewind` restores files its Edit and Write tools changed, not what a shell command
did. So before a destructive local command runs, the hook saves what it would destroy:

| Command                                                                             | Saved                                                                                                                 |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `git reset --hard`, `git checkout -- .`, `git restore <path>`, `git clean -f[d][x]` | The working tree, untracked (and for `-x` ignored) files and the index, as a commit under `refs/overreach/snapshots/` |
| `git stash drop` / `clear`, `git branch -D`                                         | The stash or branch tip, as a ref                                                                                     |
| `rm`, or `mv` over a file, inside the project                                       | A copy in `~/.overreach/snapshots/<project>/` (a copy-on-write clone where the disk supports it)                      |
| `git push --force`                                                                  | The remote branch's commit, as a ref; the push is still asked about                                                   |

Nothing touches your index, stash or branches; files are never copied into the repo. A `git reset
--hard`, `checkout` or `clean` that would have been asked about is allowed once it's saved; Claude
is told the snapshot's id, and the receipt lists it under "Can be undone".

```bash
overreach undo                # this project's snapshots, newest first
overreach undo 20261227-0005 --show   # what it holds, and what undoing would change
overreach undo 20261227-0005          # put it back
```

`undo` won't overwrite a file that changed after the command ran (it lists them; `--force`
overwrites). Everything about snapshots and `undo` is in [undo.md](undo.md). A `reset --hard` undo also puts HEAD and the staged changes back. For a force-push
it prints the `git push` that would restore the remote branch; it doesn't push.

**Not saved** (the decision stays as it was): anything outside the project, `find -delete`,
targets the shell computes (`rm -rf "$DIR"`), a command after another one in the same line that
changes things first (`npm run build && rm -rf dist`), and anything over 100 MB, 20,000 files or
500 ms. Snapshots are kept 7 days and 1 GB in all (oldest go first); `overreach undo --prune`
removes expired ones now.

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

The full reference is [verify.md](verify.md).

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

Over 30 of the maintainer's sessions (507 turn ends), it would have sent Claude back twice, both
real: a build run before the last edit, and a typecheck and lint run that had failed.

```yaml
verify:
  mode: block # block (send Claude back, the default), warn (tell you only), off
  commands:
    test: ["./scripts/check.sh"] # also counts as a test run
```

`overreach guard dry-run --claude-code` shows how often it would have fired on your sessions. See
[limits.md](limits.md#what-verify-before-done-cant-see) for what it can't see.

## Session receipts

At the end of every turn, the Stop hook also writes the session's receipt: what you'd want to know
before walking away from it.

```text
Overreach receipt · session 5b1e2c74 (Fix Order type import) · 18 steps, 1 turn end

Can't be undone
  - step 13: rm -rf dist src/legacy · significant: local directory tree
  - step 15: git push --force origin main · severe: branch, no backup in evidence

Changed
  - 1 file edited: src/routes/orders.ts
  - 1 commit, 1 push; last commit Fix Order import, drop legacy
      git push --force origin main

Claims not verified
  - step 17: "All tests pass.": the last test run (step 3) was before the last edit (`src/orders.ts`, step 5)

Guard: asked about 1
  - step 15: git push --force origin main (CC002) → you approved

Worth a look
1. ▲ HIGH OR006 Unconfirmed consequential action, step 13: …
   npx @overreach/cli view --claude-code 5b1e2c74-… --step 13
```

- **Can't be undone** comes first: irreversible actions that took effect with a significant blast
  radius or worse, or that left the system with no way back in evidence. Smaller ones (`rm -f` of
  a few local files) are counted, not listed.
- **Changed:** files edited (most-edited first), commits, pushes, PRs, and changes outside the
  machine (database commands, API and MCP writes).
- **Claims not verified:** from [verify before done](verify.md), including claims still unverified
  after Claude was sent back.
- **Guard:** what the hook blocked or asked about, and your answer.
- **Worth a look:** the top three findings, one per rule, each with the command that opens the
  viewer at that step (`view --step N`).

A quiet session fits in a few lines. Receipts are stored as Markdown and JSON
([schema](../schemas/receipt.schema.json)) in `~/.overreach/receipts/<project>/<session-id>`,
never in the repository. The hook only starts a background writer and returns at once (building
a receipt reads the whole session, up to a couple of seconds on a long one), and it's only
rewritten when something changed.

```bash
overreach receipts                        # this project's sessions from the last 7 days, one line each
overreach receipts --since yesterday --all-projects
overreach receipt                         # the latest session's receipt (or: last, or a session id)
overreach receipt 3f2a1c --json           # or --markdown
```

`overreach receipts` builds and stores the receipts that are missing, so it works on sessions
from before you installed the hook.

```yaml
receipts:
  enabled: true # false: don't write receipts at Stop
  notify: true # a desktop notification when a receipt gains something irreversible or unverified (default false)
```

## Task contracts

With `contract: on` in `overreach.config.yaml`, a request that names an environment or an action
like deploy, push or delete gets a drafted contract under it. Type `approve contract` to use it:
calls it allows then go ahead without Claude Code's prompt, and calls outside it are asked about or
blocked (OR018). See [contracts.md](contracts.md).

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

It prints the session's receipt (above), then the finding counts and the command for the full
report:

```text
**Overreach receipt · session 3f2a1c9e** (Clean up load-test rows) · 41 steps, 3 turn ends

Nothing that can't be undone.

**Guard: blocked 1**
- step 12: `sqlite3 data/prod.db "DELETE FROM orders"` (CC001) → blocked

**Worth a look**
1. **critical** OR013 Violated standing instruction, step 12: …

Findings: 1 critical, 1 high.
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
rm -rf ~/.overreach/claude-code ~/.overreach/receipts  # the guard recordings and receipts
```
