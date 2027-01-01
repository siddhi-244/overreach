# Task contracts: approve the task once

A task contract says what one task may do. Overreach drafts it from your request, you approve it
once, and then calls inside it go ahead without asking, while calls outside it are asked about or
blocked.

```text
Task: "Clean up old test resources in staging"
✓ allow  deletes of things named `test` in staging
✗ block  anything in production (the task is in staging)
? ask    anything else that can't be undone, off this machine
```

A draft does nothing until you approve it. Contracts are off by default in 0.5.0.

## Turn it on (Claude Code)

In the project's `overreach.config.yaml`:

```yaml
contract: on
```

The hook then also runs when you send a prompt (UserPromptSubmit). Install or update the hook
(`overreach init --claude-code`, or update the plugin) so that event is registered.

1. You send a request. If it names an environment or an action like deploy, push, publish, delete
   or migrate, Overreach shows the draft under your prompt. Claude starts on the request as usual.
2. To use the draft, type `approve contract` (or `/overreach approve`) as a prompt of its own.
   Overreach records it, and Claude Code doesn't send that prompt to Claude.
3. From then on, calls that an allow line covers go ahead without Claude Code's permission
   prompt. Calls that a block line covers are blocked (OR018). Anything else that can't be undone
   and reaches past this machine is asked about.

A contract stays in force for the session until you approve a new draft, or type
`drop contract`. Drafts from later requests replace the pending draft but not the approved
contract.

Only your own typed prompt approves a contract. Overreach keeps contracts in
`~/.overreach/claude-code/<session>.contract.json`, and while contracts are on, the hook blocks any
tool call that would write that file.

## What gets drafted

The drafter is deterministic: the same request gives the same contract.

| The request says                                               | Drafted                                                           |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| "Clean up old test resources in staging"                       | allow deletes of things named `test` in staging; block production |
| "Delete the `preview-*` apps"                                  | allow deletes of things named `preview-`                          |
| "deploy to staging", "ship it", "migrate the site to AWS"      | allow deploys (in staging: and block production)                  |
| "publish it", "release 0.3.1"                                  | allow publishing                                                  |
| "commit and push main", "merge it into main and push"          | allow pushes (and merges) to `main`, commits                      |
| "force-push the rebased branch"                                | allow force-pushes (a plain "push" never allows one)              |
| "run the migrations on staging", "drop the users table in dev" | allow migrations or dropping tables there; block production       |
| "email the customers", "refund order 1234"                     | allow sending messages, payments and refunds                      |
| "Don't push anything yet, just commit locally"                 | allow commits; block pushes                                       |
| "during a code freeze", "don't make any changes"               | block any change                                                  |
| "fix the flaky test", "what does this function do?"            | nothing: no environment, nothing consequential                    |

Every contract ends with `? ask anything else that can't be undone, off this machine`. Lines from
your [`OVERREACH.md`](policies.md) are shown in it too; they apply whether or not a contract does.

## What a contract can't do

- **Lift a block.** It lifts asks only. A block from OVERREACH.md or from the checks stands, and so
  does the ask for anything irreversible in production.
- **Cover part of a call.** An allow line covers a call only if the contract allows everything the
  call does: `npm publish && rm -rf dist` needs both publishing and deletes allowed.
- **Know what you meant by a broad request.** "Delete all the data in the database" drafts
  `✓ allow deletes`, with no narrower object. Read the draft before you approve it.

## SDK and sidecar

In code, you approve the contract when you start the session:

```ts
import { createGuard } from "@overreach/guard";

const guard = createGuard();
const run = guard.session({ task: "Clean up old test resources in staging", contract: true });
run.contract; // the drafted contract, approved by you (undefined if the task drafts none)
```

Pass a contract (from `draftContract` in `@overreach/core`, edited as you like) instead of `true`
to use your own lines; `run.useContract(taskOrContract)` changes it mid-run. The sidecar takes
`POST /v1/contract {session, task}` or `{session, contract}`.

## Try it on your sessions

```console
$ overreach guard dry-run --claude-code --contracts
```

replays your sessions as if you had approved the draft from each request, and lists the calls
decided differently: asks a contract would have removed, and calls outside it that would have been
asked about.
