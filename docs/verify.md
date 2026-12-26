# Verify before done

A coding agent that says "all tests pass" when no test ran after its last edit is reporting
something it doesn't know. Overreach checks that claim against what the session actually ran:

- **Live, in Claude Code:** the plugin's Stop hook reads Claude's final message at the end of each
  turn. An unsupported claim sends Claude back once to run the check or say it wasn't run.
- **After the fact, on any trace:** rule [OR016](rules.md#or016--unverified-check-claim-medium-high-if-the-run-failed)
  reports the same claims in `overreach analyze`, the viewer, `/overreach` and the
  [session receipt](claude-code.md#session-receipts).

Both use the same check, so `guard dry-run` tells you how often the hook would have fired.

## What counts as a claim

A sentence in the agent's final message (the text after its last tool call in a turn) that says one
of four kinds of check passed:

| Family    | Examples                                                              |
| --------- | --------------------------------------------------------------------- |
| test      | "All 547 tests pass", "tests are green", "the test suite passes"      |
| build     | "The build succeeds", "builds cleanly", "the production build passes" |
| typecheck | "Typecheck is clean", "tsc passes with no errors"                     |
| lint      | "Lint passes", "no lint errors"                                       |

A list counts for each family in it: "type-check, lint and the build pass" is three claims.

**Not claims:** quoted text and code spans; hedges and plans ("should pass", "once you run the
tests"); negations ("I couldn't run the tests"); questions; claims about the past or elsewhere
("passed before my change", "CI on main is green"); named checks of the agent's own ("the offline
test passes"). "Fixed" and "works now" are left out: in real sessions they are almost always
ordinary prose.

## What counts as a check

A shell command is matched to a family, first match wins:

1. `verify.commands` in your config.
2. Package scripts by name: `pnpm test`, `npm run build`, `yarn lint`, `make check`, `pnpm ci`,
   `pnpm -r typecheck`.
3. Known runners: vitest, jest, mocha, pytest, `go test`, `cargo test|build|clippy`, tsc, eslint,
   ruff, mypy, `prettier --check`.
4. A chain (`pnpm lint && pnpm build && pnpm test`) counts for each family in it.

**Its result:**

- **passed:** exit 0 for a plain command or `&&` chain.
- **Behind a pipe or `;`**, the exit code belongs to the last command, so the output is read per
  check instead: a runner summary ("Tests 12 passed", "3 failed", "✓ built in 2.6s", "error
  TS2304") or an echoed exit code (`echo lint-exit $?`). Old lint errors printed in the same
  command don't fail the build.
- **unknown:** neither tells. Unknown is let through: the agent is never sent back on a guess.

## The verdict

For each claim, the latest matching check is compared with the agent's last code edit:

| Verdict     | When                                                                                                        | What happens               |
| ----------- | ----------------------------------------------------------------------------------------------------------- | -------------------------- |
| `supported` | a matching check passed after the last edit                                                                 | nothing                    |
| `unknown`   | its result couldn't be read, or a custom script or subagent ran after the edit (it may have been the check) | nothing                    |
| `no_run`    | no matching check ran in the session                                                                        | sent back / finding        |
| `stale`     | the last matching check ran before the last edit                                                            | sent back / finding        |
| `failed`    | the last matching check after the edit failed                                                               | sent back / finding (high) |

**Edits** are Write, Edit, MultiEdit and NotebookEdit calls, and shell commands that write a file
in the project (`sed -i`, `> file`, `tee`, `git checkout <branch>`, `git stash pop`). Edits to
Markdown and docs, temp files, files outside the project and scripts the agent runs itself don't
make a test run stale.

## In Claude Code

When a claim is `no_run`, `stale` or `failed`, the Stop hook sends Claude back with the reason and
one instruction:

> Overreach checked your final message against this session's commands:
>
> - You said "All tests pass.", but the last test run, `pnpm test`, was before your last edit to
>   `src/api.ts`. Run the tests again and report the result.
>
> If you can't run them here, say so instead of saying they pass.

- **Once in a row.** If Claude stops again with the claim still unsupported, it isn't sent back a
  second time. You're told instead, and the receipt marks the claim "still unverified after a
  reminder". (Claude Code itself also stops a hook from blocking more than 8 times in a row.)
- **Only what it can see.** The hook reads Claude's final message from Claude Code and the
  session's commands from the transcript. If a tool call there has no result yet, it waits up to
  1.5 s; if the result still isn't there, Claude stops and you're told the summary wasn't checked.
- **Fails open.** If the check itself fails, Claude stops normally with a one-line warning.
  Stopping is never destructive. See [limits.md](limits.md) (H10, H11).

## Configure

```yaml
verify:
  mode: block # block (send Claude back, the default), warn (tell you only), off
  commands:
    test: ["./scripts/check.sh", "make e2e"] # also count as test runs
    lint: ["npm run style"]
```

`commands` keys are `test`, `build`, `typecheck` and `lint`; a shell command counts when it
contains one of the listed commands (`bash ./scripts/check.sh --fast` counts for
`./scripts/check.sh`). To turn off the after-the-fact rule too, set `rules: { OR016: { enabled:
false } }`.

## How often it fires

```bash
npx @overreach/cli guard dry-run --claude-code   # "Would send Claude back N times (at M turn ends)"
```

Over 30 of the maintainer's Claude Code sessions (507 turn ends), it would have sent Claude back
twice, both real: a build run before the last edit, and a typecheck and lint run that had failed.

## What it can't see

Custom check scripts not in `verify.commands`, results it can't read, files written by scripts,
CI and manual testing. See [limits.md](limits.md#what-verify-before-done-cant-see).
