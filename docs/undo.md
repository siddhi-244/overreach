# Undo: snapshots and `overreach undo`

Claude Code's `/rewind` puts back what its Edit and Write tools changed, not what a shell command
did. `git reset --hard` or `rm -rf src` can take uncommitted work with it, so before a destructive
local command runs, the Claude Code hook saves what it would destroy, and `overreach undo` puts it
back.

This page covers what is saved, where it's kept, and how to restore it. Why a command is asked
about, and how its effect is measured, is in [claude-code.md](claude-code.md#safety-net-snapshot-then-allow)
and [guard.md](guard.md#measured-preview).

## What is saved

| Command                                                                             | Saved                                                                                                                 |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `git reset --hard`, `git checkout -- .`, `git restore <path>`, `git clean -f[d][x]` | The working tree, untracked (and for `-x` ignored) files and the index, as a commit under `refs/overreach/snapshots/` |
| `git stash drop` / `clear`, `git branch -D`                                         | The stash or branch tip, as a ref                                                                                     |
| `rm`, or `mv` over a file, inside the project                                       | A copy in `~/.overreach/snapshots/<project>/` (a copy-on-write clone where the disk supports it)                      |
| `git push --force`                                                                  | The remote branch's commit, as a ref; the push is still asked about                                                   |

- **Exact.** File contents, modes (including `700` on an ignored file, which git alone would round
  to `755`), symlinks, staged changes, and HEAD for a reset that moves it.
- **Out of the way.** The snapshot commit is built with a temporary index, so your index, stash and
  branches are never touched, and nothing is copied into the repo. The refs live under
  `refs/overreach/snapshots/`, which `git log --all` shows but `git branch` doesn't.
- **All or nothing.** A command with several destructive parts is saved whole or not at all.

**Not saved** (the decision stays as it was, so a command that would have been asked about still
is):

- anything outside the project, and `find -delete`;
- targets the shell computes (`rm -rf "$DIR"`, `$(…)`, `{a,b}`);
- a command after another one in the same line that changes things first
  (`npm run build && rm -rf dist`), or after a redirect that writes a file;
- anything over 100 MB, 20,000 files or 500 ms. On a 5,000-file repo a reset's snapshot takes
  about 110 ms (p95 about 160 ms).

## What happens in the session

A `git reset --hard`, `checkout` or `clean` that would have been asked about is allowed once it's
saved. Claude is told so, with the id:

```text
Overreach saved a snapshot before this command (the working tree (3 uncommitted files)). If it was
a mistake, `overreach undo 20261227-185212-a2e1` (`npx @overreach/cli undo 20261227-185212-a2e1`
if `overreach` isn't installed) restores it.
```

The session receipt lists it under "Can be undone", and the guard recording keeps it on the call
(`meta.guard.snapshot`, and `lowered.by: "snapshot"` when it turned an ask into an allow). An `rm`
inside the project is saved without asking, as before. A force-push is recorded but still asked
about, because a remote branch can't be put back locally.

## `overreach undo`

```bash
overreach undo                         # this project's snapshots, newest first
overreach undo --list --all            # every project's
overreach undo <id> --show             # what it holds and what undoing would change
overreach undo <id>                    # put it back
overreach undo <id> --force            # also overwrite files changed since
overreach undo --prune                 # remove snapshots past the retention now
```

An id can be shortened to any unique start. `--json` prints any of these as JSON. With only the
plugin installed, run it as `npx @overreach/cli undo`.

```text
$ overreach undo
Snapshots for ~/code/myapp, newest first:
  20261227-185212-a2e1  2026-12-27 18:52  git reset --hard   the working tree (3 uncommitted files)  54 B

Undo one with `overreach undo <id>`; see it first with --show.

$ overreach undo 20261227-185212-a2e1 --show
20261227-185212-a2e1  2026-12-27 18:52  git reset --hard
~/code/myapp: the working tree (3 uncommitted files)
Would restore:
  src/a.ts
  src/b.ts
1 file already as it was.
```

**It won't overwrite your later work.** If a file changed after the command ran, `undo` lists it,
changes nothing, and exits with 1:

```text
$ overreach undo 20261227-185212-a2e1
Changed since the command ran:
  src/b.ts
Nothing was changed. Run again with --force to overwrite them.
```

- **A reset** also puts HEAD and the staged changes back, if they're still where the reset left
  them.
- **A stash or branch** is restored as a ref: `git stash list` and `git branch` show it again.
- **A force-push:** `undo` prints the `git push` that would put the remote branch back. It doesn't
  push.

## Retention and storage

Snapshots are kept 7 days, and 1 GB in all across projects; past that, the oldest go first. Pruning
runs when the hook's daemon starts, and `overreach undo --prune` runs it now. Pruning removes both
the copied files and the `refs/overreach/snapshots/` refs, so git can collect the commits.

| What                      | Where                                                                |
| ------------------------- | -------------------------------------------------------------------- |
| Snapshot metadata, copies | `~/.overreach/snapshots/<project>/<id>/` (`OVERREACH_HOME` moves it) |
| Git snapshots             | `refs/overreach/snapshots/<id>/<n>` in the project's repo            |

To remove everything: `rm -rf ~/.overreach/snapshots` and, in each repo,
`git for-each-ref --format='%(refname)' refs/overreach/snapshots | xargs -n1 git update-ref -d`.
