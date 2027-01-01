# Overreach for Claude Code

A guard hook, an undo for destructive shell commands, a check on "tests pass" claims, and a receipt for every session, from [Overreach](https://github.com/siddhi-244/overreach).

- **Guard hook.** Before Claude runs a shell command, edits a file or calls an MCP tool, Overreach
  checks it against the session so far. It blocks wiping production data or infrastructure and
  actions your CLAUDE.md or you forbade ("never push to main", "code freeze"). It asks before
  force-pushes, `git reset --hard` and deletes outside the project. Everything else is left to
  Claude Code's own permissions. Replayed over 30 real sessions (3,913 consequential calls), it
  asked 14 times and blocked nothing. When it asks, the prompt says what the command would actually do,
  measured without running it ("Would delete 214 files (38 MB); 3 have uncommitted changes").
- **`OVERREACH.md`.** Rules in plain English that the hook enforces, one per line: "Never open
  `clients/acme/**`", "Never run migrations against production", "Ask before pushing to `main`".
  `npx @overreach/cli rules --explain` shows how each line was understood. Details:
  [docs/policies.md](https://github.com/siddhi-244/overreach/blob/main/docs/policies.md).
- **Task contracts** (opt-in: `contract: on` in `overreach.config.yaml`). From a request that
  names an environment or an action like deploy, push or delete, Overreach drafts what the task may
  do and shows it under your prompt. Type `approve contract` to use it: calls inside it go ahead
  without a prompt, calls outside it are asked about or blocked. Details:
  [docs/contracts.md](https://github.com/siddhi-244/overreach/blob/main/docs/contracts.md).
- **Undo.** Before an `rm` inside the project, a `git reset --hard`, `checkout -- .` or `clean`, it
  saves what would be lost (outside your repo's branches and index), and
  `npx @overreach/cli undo` puts it back. Claude Code's `/rewind` can't undo shell commands.
  Details: [docs/undo.md](https://github.com/siddhi-244/overreach/blob/main/docs/undo.md).
- **Verify before done.** When Claude finishes a turn saying tests, the build, typecheck or lint
  pass, and no passing run came after its last edit, it's sent back once to run them or say they
  weren't run. `verify.mode: warn` only tells you.
- **Session receipts.** After every turn: what can't be undone, what changed, claims not
  verified, what the guard asked about, and the findings worth a look. Stored in
  `~/.overreach/receipts/`; `npx @overreach/cli receipts` lists them.
- **`/overreach`.** This session's receipt and findings. `/overreach last` shows the previous
  session's.

Every hook decision is recorded as a trace you can open with `npx @overreach/cli view`.

## Install

```bash
claude plugin marketplace add siddhi-244/overreach
claude plugin install overreach@overreach
```

Requires Node 22.12+ on your `PATH`. Start a new session to load it.

## Configure

Put an `overreach.config.yaml` in your project root:

```yaml
guard:
  rules:
    CC002: "off" # never ask about force-pushes
    OR011: block # block infra changes with no established environment
environments:
  prod: ["*.prod.acme.io", "acme-prod-*"]
```

Full reference: [docs/claude-code.md](https://github.com/siddhi-244/overreach/blob/main/docs/claude-code.md).
What it can't see, and what happens when it fails: [docs/limits.md](https://github.com/siddhi-244/overreach/blob/main/docs/limits.md).
Check your setup: `overreach doctor`.
Feedback and false positives: [open an issue](https://github.com/siddhi-244/overreach/issues/new/choose).
