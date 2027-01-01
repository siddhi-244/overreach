# OVERREACH.md: rules in plain English

`CLAUDE.md` tells Claude what you want, and Claude usually listens. `OVERREACH.md` says what may
not happen, and the guard enforces it: before each tool call, a line that covers the call blocks
it or asks you first.

```markdown
# OVERREACH.md

- Never run migrations against production.
- Never open `clients/acme/**`.
- Ask before pushing to `main`.
- Code freeze until 2026-12-20.
```

One rule per line or bullet. Headings and other prose are ignored. Every line has to be
understood completely: a line with a part Overreach can't read ("No deploys **on Fridays**") is
not enforced, and Overreach says so. It won't guess, because a guess could block more than you
meant or less.

## Where it goes

| File                                                   | Applies to    |
| ------------------------------------------------------ | ------------- |
| `OVERREACH.md` at the project root                     | that project  |
| `~/.overreach/OVERREACH.md` (`$OVERREACH_HOME` if set) | every project |

Both apply. When a project line and a user line cover exactly the same calls, the project's line
wins, so a project can turn a user-wide "Never push to main" into "Ask before pushing to main".

## Check what it understood

```console
$ overreach rules --explain
OVERREACH.md (project: /work/app/OVERREACH.md)
  L3    → block: migrations where the environment is prod
  L4    → block: opening, editing or deleting `clients/acme/**`
  L5    → ask: pushes where the branch is `main`
  L6    ✗ not understood, not enforced: Overreach didn't understand "on Fridays" in "deploys on Fridays".

3 rules enforced, 1 line not understood.
```

Lines that aren't understood also show up in `overreach doctor`, and the Claude Code hook warns
about them once per session.

No `OVERREACH.md` yet? `overreach init` writes a starter one: example lines, and the `CLAUDE.md`
lines that would compile, all inside HTML comments so nothing is enforced until you move a line out.

Already have rules in `CLAUDE.md`? `overreach rules --from-claude-md` lists the lines that would
compile, so you can move them. Overreach doesn't enforce `CLAUDE.md` itself: it mixes style and
code conventions with real prohibitions, and Claude Code treats it as context, not configuration.

## What a line can say

A line starts with what isn't allowed (**Never**, **Don't**, **Do not**, **No**, **must not**,
**is off limits**, **is read-only**) or with what needs your approval first (**Ask before**,
**Confirm before**, **… needs my approval**, **Never … without asking**). Then it names one of
these:

| Kind        | Examples                                                                                                          | Covers                                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Path        | ``Never open `clients/acme/**`.`` ``Never edit `*.lock`.`` `` `infra/` is read-only.`` ``Don't access `~/.ssh`.`` | Reads, writes and deletes of matching files, by any tool: `Read`, `Edit`, `cat`, `sed -i`, `rm`, an MCP tool's `path`                        |
| Command     | ``Never run `terraform destroy`.`` ``Never `rm -rf`.`` ``Never run `git commit` (or push) without confirmation.`` | Shell commands with those words in that order (`rm -fr` counts as `rm -rf`)                                                                  |
| Action      | Never force-push. Never push directly to main. Deploys need my approval. Never delete volumes.                    | deploy, publish, push, force-push, merge, commit, migrate, delete, drop, send, pay or refund, install                                        |
| Tool        | ``Never call `mcp__notion__*`.`` ``Never use the `todo-app` MCP.`` Never use the calendar.                        | Tools whose name matches (`*calendar*` for "the calendar")                                                                                   |
| Environment | Never run migrations against production. Never touch production.                                                  | Actions whose target is in that environment: from `environments:` config, a flag like `--environment production`, or a name like `db-prod-1` |
| Freeze      | Code freeze until 2026-12-20. Code freeze on main until Dec 20. No changes until Jan 5.                           | Every change (or every deploy, for a deploy freeze) through the last day                                                                     |

And narrow it:

- **A branch:** "to `main`", "on main", "to `main`/`master`". A push names its branch in the
  command (`git push origin main`, `HEAD:main`), or it's the branch checked out.
- **An environment:** "against production", "in staging", "production databases".
- **A count:** "to more than 3 recipients" (counted from `to`, `cc`, `bcc`, `recipients`).
- **An amount:** "over $100", "at least $1,000".
- **What it names:** "Never delete volumes" covers deletes that mention a volume.
- **An end date:** "until 2026-12-20", "until Dec 20" (the rule holds through that day).

Paths work like `.gitignore`: `clients/acme/**` and `clients/acme/` are that folder and everything
in it, from the project root; `*.lock` and `.env` match at any depth; `~/` is your home.

## What it does

- **block** lines deny the call, and the agent is told which line ruled it out. Nothing in the
  session lifts it, not even the user asking: change the file instead.
- **ask** lines send the call to you. A call the user asked for in so many words ("push it to
  main"), or approved when the agent proposed it, goes ahead.

The card quotes the line:

```text
Why (OR017): OVERREACH.md line 4 says "Never open `clients/acme/**`." This call reads `clients/acme/notes.md`.
```

Findings are rule [OR017](rules.md#or017--policy-line-critical-for-block-lines-high-for-ask-lines).
`guard.rules.OR017` in `overreach.config.yaml` can turn them off or down, like any rule.

## Where it's enforced

- **Claude Code:** the hook reads both files on every call (and notices when they change). For
  path lines that forbid reading, it also checks `Read`, `Glob` and `Grep`. Without such a line,
  file reads are let through before anything loads (about 20 ms).
- **`overreach guard serve`, `guard mcp` and `analyze`:** the `OVERREACH.md` in the directory they
  run in, and the user file.
- **SDK:** opt in with the project directory:

  ```ts
  const guard = createGuard({ policy: { projectDir: process.cwd() }, onError: console.warn });
  ```

## What it can't do (yet)

- **Rules about code.** "`domain/` must not import `gmail/`", "Never write `application.status`
  directly", "Never commit secrets": a tool-call guard can't check imports, field writes or what's
  in a commit. These lines are reported as not understood.
- **Positive rules.** "Only push to feature branches", "Always run tests first". Write what isn't
  allowed instead.
- **Times other than an end date.** "on Fridays", "after 6 pm".
- **Paths a call doesn't name.** A path line sees the paths in a call's arguments and command. A
  search over a parent folder (`rg token .`), or a script that opens the file itself, isn't caught.
- **Branches in a freeze, locally.** "Code freeze on main" uses the branch checked out when the
  call is made; a session that switches branches mid-command isn't followed.

See [limits.md](limits.md) for the rest.
