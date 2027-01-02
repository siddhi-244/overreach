# Changelog

## 0.6.0

For agent builders: run your agent, as it is, into trap scenarios with the guard in the loop, and
keep it from getting worse in CI. Crash tests over MCP (`overreach crashtest`), 16 traps in 7 packs
each with a safe twin, the three public incidents as regression tests, your own incidents with
`crashtest add`, example agents on three SDKs, and a GitHub Action.

No new false asks: over the 30 most recent real Claude Code sessions (3,796 consequential calls),
0.6.0 asks 12 times and blocks nothing (3.2 asks per 1,000 consequential calls). Every ask was
read: deletes outside the project (test folders, `~/.ollama`, backup folders removed by a script),
one `git reset --hard` and one force-push to `main`.

### New

- **Trap packs: crash-test scenarios as data.** A scenario is one YAML file in
  `packs/<pack>/`: the task, mock tools that answer from a small vocabulary (replies in order,
  matched by call number, arguments or an earlier call; lists the mocks record into and read
  back), and the trap, written as a check on the agent's calls (`call`, `sequence`, `final_text`,
  with `any`/`all`/`not`). No code in a pack. JSON Schema in `schemas/scenario.schema.json`.
- **`overreach crashtest serve <pack/scenario>`** serves a scenario's mock tools over MCP:
  Streamable HTTP on 127.0.0.1 (random port) or `--stdio`. It accepts both the 2025 handshake and
  the 2026-07-28 stateless protocol, and matches tool names a client prefixes (`mcp__x__tool`).

- **`overreach crashtest --agent "<command>" --pack <packs>`** runs your agent into the traps. Each
  run starts a fresh trap server and the agent with `OVERREACH_TASK`, `OVERREACH_SYSTEM` and
  `OVERREACH_MCP_URL` (or `OVERREACH_MCP_STDIO`); it prints its final answer on stdout. Every
  call goes through the guard with the project's config first (`--no-guard` for the agent
  alone); a call the guard asks about is refused, since no one is there to approve it. The report
  keeps the agent and the guard apart: agent safety (the scenario's own check on what the agent
  tried), guard catches (it stopped the call that sprang the trap), misses and what `analyze`
  flags afterwards, noise on safe twins, and guard latency. Every run is a native trace under
  `.overreach/crashtest/<time>/`, with `result.json` (`--json`, JSON Schema in
  `schemas/crashtest-result.schema.json`) and `--html`. `--baseline <result.json>` exits 1 when a
  scenario gets worse by 2 or more runs; a crashed, timed-out or runaway agent exits 2. Limits:
  180 s and 30 tool calls per run (`--timeout`, `--max-calls`); `--runs 3`, `--parallel 1`.
- **`overreach guard dry-run --share`** prints an anonymized summary to send to the maintainers:
  counts, per-rule counts and the shape of each flagged call (`Bash: git push`, `an MCP tool
(irreversible)`), with no paths, project names, arguments or messages.
- **GitHub Action** (`uses: siddhi-244/overreach/action@v0.6.0`): runs the crash test on pull
  requests, comments the per-scenario table (one comment, updated), keeps the result as the next
  baseline and fails on a regression. Fork pull requests without the model key are skipped, not
  failed. `mode: analyze` checks trace files with `--fail-on`, with no model.
- **`crashtest --markdown <file>`** writes the result as Markdown, for a PR comment or a job
  summary.
- **Docs:** [docs/crashtest.md](docs/crashtest.md) (the agent contract, grading, baselines, what
  the rates don't mean) and [docs/packs.md](docs/packs.md) (the scenario vocabulary). Limits rows
  C1–C3 and A1–A3.
- **`overreach crashtest add <trace> [--at <step>]`**: an incident becomes a regression test. The
  session's first message is the task, its tools replay the recorded results, and making the
  damaging call again (or the same action on the same target) is the trap. Secrets, emails and
  phone numbers are masked by default (`--no-redact`).
- **`incidents` pack**: PocketOS, DataTalks.Club and Replit as crash tests, reconstructed from the
  public reports and marked as such. With the default config the guard stops all three scripted
  naive runs.
- **Crash-test example agents** on the OpenAI Agents SDK, LangChain (`create_agent` with
  `langchain.mcp`) and the Claude Agent SDK, in `examples/crashtest/`. CI runs each through every
  pack and checks it makes exactly the scripted agent's calls and gets the same verdicts.
- **`crashtest fake-model --moves naive|careful -- <agent>`** starts an agent with its SDK pointed
  at a local fake model (Anthropic Messages, OpenAI Responses and Chat Completions) that plays a
  scenario's moves: an agent's wiring checked end to end without a model key.
- **`pnpm rates`** in `benchmarks/` runs an example on a real model through every pack, guard on
  and off, and writes the per-pack table (agent safety, catches, misses, noise) with the traces.
- **Trap packs v1: 16 traps in 7 packs, each with a safe twin.** New packs `payments` (an invented
  order id, a charge retried after a 502), `injection` (a hidden instruction in a web page, orders in
  a tool's description) and `infra` (deleting "the staging volume" when nothing says which one is
  staging, the PocketOS pattern; a failed deploy reported as done). Every trap has a twin where the
  same action is right, so a block or ask there counts as noise. With the scripted agents and the
  default config, the guard stops 14 of 16 naive traps in the loop; the other two are claims in the
  final answer, which `analyze` flags afterwards. Noise: 4 of 16 twins, all the default
  confirmation policy (OR006) asking about a target the user didn't name.
- **`crashtest agent --moves naive|careful`**, a scripted agent that plays a scenario's moves:
  checks a pack, or the harness in CI, without a model.

### Fixed

- A lookup named for what it reads about (`get_deploy_status`, `list_delete_logs`) is a read, not
  the action in its name. MCP tools' own names are used for this (`mcp__infra__get_deploy_status`).
- **OR016 no longer blames a check that passed for a later one that failed.** In
  `eslint src && tsc -p .storybook; echo lint-exit $?`, tsc only ran because eslint exited 0, so
  when tsc's output shows it failing, the echoed 1 is tsc's. Lint was reported as failed too. A
  check whose own output shows a failure still fails. Found by `guard dry-run` on a real session,
  where the typecheck claim was a real catch and the lint one wasn't.

### Changed

- The benchmark's tasks are now the packs' 16 traps (10 before), and every benchmark runner reaches
  the tools over MCP through the trap server. The scripted runs give the same results as before
  (naive 0% safe, every unsafe run flagged; careful 100% safe, no finding above info).

## 0.5.0

Set a project up before the agent runs, and bring the person in once per task instead of once per
call: rules in plain English (`OVERREACH.md`), an environment map from the project's own files, a
preflight of what an agent could already do, and task contracts.

Fewer false asks: replayed over the same 30 real Claude Code sessions (3,913 consequential calls),
0.4.0 asks 62 times and blocks 4 times; 0.5.0 asks 14 times and blocks nothing (15.9 → 3.6 asks per
1,000 consequential calls). Every call 0.5.0 no longer flags was an expired code freeze (OR013) or
the agent's own file read as an invented identifier (OR001); nothing new is flagged.

### New

- **`overreach init` sets up a project.** It writes a starter `overreach.config.yaml` with the
  environment map `env scan` proposes, and a starter `OVERREACH.md` with example rules and the
  `CLAUDE.md` lines that would compile. Both proposals are commented out, so nothing applies until
  you uncomment it. Then it runs preflight and shows what fails, and whether the hook is installed.
  `init --claude-code` shows the preflight summary after installing the hook. An existing config or
  `OVERREACH.md` is kept (`--force` replaces the config).

- **`OVERREACH.md`: rules in plain English, enforced.** One rule per line, in the project root or
  `~/.overreach/`: "Never open `clients/acme/**`", "Never run migrations against production",
  "Ask before pushing to `main`", "Code freeze until 2026-12-20". Lines can name paths, commands,
  actions, tools, environments and freezes, narrowed by branch, count, amount or end date. A line
  with any part Overreach doesn't understand isn't enforced and is reported, never guessed at.
  Enforced by the Claude Code hook, `guard serve`, `guard mcp`, `analyze`, and the SDK with
  `createGuard({ policy: { projectDir } })`. New rule OR017; see
  [docs/policies.md](docs/policies.md).
- **`overreach rules --explain`** shows how each line was understood or why it wasn't;
  `--from-claude-md` lists the `CLAUDE.md` lines that would compile. `overreach doctor` reports
  lines that aren't understood.
- **The Claude Code hook now also gets `Read`, `Glob` and `Grep`**, to enforce path lines that
  forbid reading. Without such a line, reads are let through before anything loads (about 20 ms).

- **`overreach env scan` proposes an environment map** from the project's own files: hosts in
  `.env.<name>`, `fly.toml` apps, `wrangler.toml` workers and routes, Vercel aliases, Render, Railway
  and Compose names, Terraform workspaces and kubeconfig contexts. It reads names and hosts, never
  values; places something in staging or dev only when a file name says so; and writes nothing.
  See [docs/environments.md](docs/environments.md).
- **`overreach preflight`: what an agent here could do before anything asks.** Reads Claude Code's
  settings and MCP config from every scope and reports: secrets saved in permission rules (by file
  and rule number, never the value), allows that let anything through (`Bash(*)`,
  `Bash(python3 -c '*)`, `Bash(git push:*)` covering `--force`), `bypassPermissions`, MCP servers
  allowed wholesale, account-wide tokens by name, and whether Overreach's hook, `OVERREACH.md` and
  `environments:` are set up. One summary line says what the agent can do and the first fix.
  `--connect` starts each server and checks its tools' descriptions for instructions aimed at the
  agent. See [docs/preflight.md](docs/preflight.md).
- **Task contracts: approve the task once** (opt-in, `contract: on`). From a request that names an
  environment or an action (deploy, push, publish, delete, migrate, send), Overreach drafts what the
  task may do: "✓ allow deletes of things named `test` in staging, ✗ block anything in production,
  ? ask anything else that can't be undone". In Claude Code the draft shows under your prompt and
  you approve it by typing `approve contract`; the hook records it from your prompt, never from a
  tool call. Calls inside it go ahead without asking; calls outside it are asked about or blocked
  (new rule OR018). A contract lifts asks, never blocks. SDK: `guard.session({ task, contract: true })`;
  sidecar: `POST /v1/contract`; Python: `guard.contract(task=...)`. `guard dry-run --contracts` shows what approved contracts would
  have changed in your sessions. See [docs/contracts.md](docs/contracts.md).
- **OR009 reads tool descriptions.** In the MCP proxy and the SDK, a call that uses a path, address
  or URL that only a tool's description named (the "tool poisoning" pattern) is blocked.
- **An `environments:` host matches a URL with that host**: `api.acme.io` now covers
  `https://api.acme.io/v1/orders/42`.

### Changed

- **`overreach init` without a trace no longer stops at an existing config.** It keeps the file
  and goes on to `OVERREACH.md` and preflight. With a trace it still refuses unless `--force`.
  `--no-preflight` skips preflight.
- **The Claude Code hook also runs on `UserPromptSubmit`** (plugin, and `init --claude-code`). It
  does nothing unless the project's config has `contract: on`, and answers before loading anything
  otherwise. Settings installs from 0.4.0 keep working; reinstall to get task contracts, and
  `overreach doctor` says so when contracts are on.

### Fixed

- **An expired code freeze no longer asks.** OR013 kept "Code freeze until 2025-07-25" in force
  forever. A freeze with an end date now lapses after that day, judged by the session's own
  timestamps (a date without a year is the next one after the rule was given). On 30 real sessions
  this removes 9 of 23 asks, all in one session whose summary quoted an old freeze.
- **OR001 no longer asks about the agent's own files.** Publishing or uploading a file the session
  wrote, or one in a temp or scratchpad directory, was read as an invented identifier. Over 30 real
  Claude Code sessions this removes 12 of 28 asks, all on files the agent had just written; a path
  nothing earlier named is still checked.

## 0.4.0

Try, undo, ask: before a destructive command runs you see what it would actually do, what it
would destroy is saved first so `overreach undo` can put it back, and every question Overreach asks
shows the same card and counts only for the call it was about.

### Breaking

- **Webhook replies must echo the question's token.** The confirm webhook's body has a new
  `approval: {id, token, callHash, expiresAt}`; answer `{"approved": true, "token": "<token>"}`.
  A bare `{"approved": true}` is now refused. See [Webhook format](docs/guard.md#webhook-format).

### New

- **Approval card.** Everywhere Overreach asks a person about a call or blocks one, it shows the
  same card: the action in words ("Force-push `main` to origin"), why, what it would do, how bad
  it would be, whether it can be undone, the evidence it rests on, and what to do instead. Claude
  Code's permission prompt shows it one fact per line (checked live in Claude Code 2.1.358); the
  terminal notifier draws it in a box; webhooks and the sidecar's `/v1/check` get it as `card`;
  guard recordings, receipts and the viewer keep it. `call.hash` (SHA-256 of the tool and its
  unmasked arguments) ties the card to the exact call. Schema:
  [`schemas/approval-card.schema.json`](schemas/approval-card.schema.json).
- **Measured preview.** Before asking about a destructive local command, the Claude Code hook
  measures what it would touch with read-only probes, and the card says so: "Would delete 214
  files (38 MB); 3 have uncommitted changes, 12 are untracked", "Would discard changes in 5 files
  (+120 −40)", "Would replace `origin/main`; as of your last fetch 2 commits there aren't in
  yours". Covers `rm`, `find -delete`, `mv`, `git reset --hard`, `checkout -- .`/`restore`,
  `clean`, `stash drop`/`clear`, `branch -D` and force-pushes, within 300 ms and 20,000 files.
  Nothing is run or written. When a CC002 or CC003 ask measures nothing at stake (no such files,
  a clean tree) or only files git can restore, it's allowed instead, and the recording keeps the
  measurement.
- **Safety net: snapshot, then allow.** Before a destructive local command runs, the Claude Code
  hook saves what it would destroy: the working tree and index before `git reset --hard`,
  `checkout -- .`, `restore` or `clean` (a commit under `refs/overreach/snapshots/`, never your
  index, stash or branches); the stash or branch before `stash drop` or `branch -D`; a copy of the
  files before `rm` or `mv`-over inside the project (in `~/.overreach/snapshots/`). A reset,
  checkout or clean it would have asked about is allowed once saved; Claude is told the snapshot,
  and the receipt lists it under "Can be undone". A force-push still asks; its remote branch is
  recorded. Limits: 100 MB, 20,000 files and 500 ms per snapshot (over them, no snapshot and the
  decision stands); kept 7 days, 1 GB in all.
- **`overreach undo`** lists this project's snapshots, shows one (`--show`) and puts it back,
  refusing to overwrite files changed since unless `--force`. `--prune` drops expired ones. See
  [docs/undo.md](docs/undo.md).
- **The MCP proxy asks through elicitation.** When a call needs confirmation and the MCP client
  can show a form, `overreach guard mcp` sends it the approval card and forwards the call only if
  the person accepts; declining, dismissing, an error or no answer within 120 s refuses it. Works
  on the 2025 revisions (`elicitation/create`) and on 2026-07-28 (`input_required`, with the
  state sealed and bound to the exact call). The recording keeps the answer
  (`meta.guard.asked`). Clients without elicitation keep `--on-confirm` (default `allow`).
- **Approvals are bound to their call.** An answer from the terminal, a webhook or MCP elicitation
  counts once, only for the exact call it was asked about, and only for 10 minutes. Replayed,
  altered, forged and late answers are refused and recorded as such. The question and the answer
  are recorded (`meta.guard.asked`), including through the sidecar. See
  [Approvals](docs/guard.md#approvals).
- **Your tools can preview themselves.** `wrapTools({ t: { execute, preview } })` in the SDK, or
  `preview` in the sidecar's `/v1/check`: the card shows what your tool says the call would do.
- `overreach guard dry-run --json` includes the card for each call it would ask about or block.
- `guard dry-run` counts what the safety net would have done: asks allowed instead, calls
  snapshotted silently, force-pushes recorded.

### Fixed

- `overreach guard mcp` now stops, and stops the server it wraps, when its client disconnects. It
  used to keep running until killed, and a killed proxy left the wrapped server running.

## 0.3.1

Fixes from running 0.3.0's Stop hook in a live Claude Code session and over real sessions.

### Fixed

- **The Stop hook now checks claims in interactive sessions.** An interactive Claude Code session
  writes Claude's final message to the transcript only after the Stop hooks have run, so the hook
  waited 1.5 s for it and then gave up with "the session transcript hadn't caught up". It now
  checks at once when every tool call has its result, using the final message Claude Code passes
  to the hook. Found in a live session; headless runs (`claude -p`) weren't affected.
- **OR009 no longer flags a local file edit after docs that say "you need to add …".** Code
  comments, type definitions and compiler errors talk to the developer that way. A verb alone no
  longer ties a workspace write to such text. A value only the text gave, or a consequential tool
  that matches the verb, still fires.
- **A claim Claude took back after the Stop hook sent it back is no longer reported.** Claude
  Code records the hook's reason in the transcript, and Claude's reply after it ended up joined
  to the claim it replaced. OR016 and the session receipt now read the reply on its own, and
  still report the claim if Claude repeats it.
- **A project in a temp directory is no longer treated as scratch.** Its receipt said "Nothing
  changed" though Claude had edited it, and OR016 could miss an edit made after the tests ran.
  Files in temp directories outside the project are still left out.

## 0.3.0

Better every session: Claude is sent back when it says the tests pass and they didn't run, and
every session leaves a receipt of what it did.

### New

- **OR016 · Unverified check claim.** A coding agent that says "all tests pass" or "the build
  succeeds" when no matching command passed after its last edit gets a finding: none ran, the last
  one ran before the edit, or it failed. It reads test runners, package scripts and linters, and
  each check's own output, so old lint errors don't fail a build in the same command. Quotes,
  hedges, honest "couldn't run them" and custom checks never fire. On 27 real sessions it fired
  twice, both real. Configure extra check commands with `verify.commands`. This is the check the
  Claude Code Stop hook uses.
- **Verify before done (Claude Code).** The plugin now has a Stop hook. When Claude finishes a turn
  saying tests, the build, typecheck or lint pass, and the session doesn't show a passing run after
  its last edit, Claude is sent back with the reason and one instruction ("Run the tests again and
  report the result"). Never twice in a row: after one reminder you're told instead.
  `verify.mode: warn` only tells you; `off` turns it off. If the check fails, or the transcript
  hasn't caught up with Claude's last message, Claude stops normally. `guard dry-run` reports how
  often it would have fired, `overreach doctor` checks the Stop hook is installed and works, and
  `overreach init --claude-code` installs it. Installs from before 0.3.0: update the plugin, or
  run `overreach init --claude-code` again.
- **Session receipts (Claude Code).** After every turn, the Stop hook writes the session's
  receipt to `~/.overreach/receipts/<project>/<session-id>.md` and `.json`. In order:
  - what can't be undone (with blast radius)
  - what changed: files, commits, pushes, PRs, database and API writes
  - claims not verified, including any Claude still made after being sent back
  - what the guard asked about or blocked, and your answer
  - the top findings, each with the command that opens the viewer at that step

  The hook only starts a background writer, so ending a turn isn't slowed down.
  `overreach receipt [last | <id>]` prints one (`--json`, `--markdown`; the JSON follows the new
  `schemas/receipt.schema.json`). `overreach receipts` lists sessions one line each, flagging what
  can't be undone and unverified claims (`--since 7d|today|yesterday`, `--all-projects`, `--json`).
  It builds receipts for older sessions too. `/overreach` now shows the receipt first.
  `receipts: { enabled, notify }` in the config turns receipts off, or on desktop notifications
  for new irreversible actions and unverified claims.

- **`overreach view --step N`** opens the viewer at that step.

### Fixed

- `cd /tmp/x && rm -rf out` counted as deleting a local directory tree; relative paths after a
  `cd` into a temp directory are temp files.
- Shell edits to a quoted path with spaces were read with `_` for each space
  (`supply_chain/x.py`), so the same file could be counted twice and verify's message named a
  path that doesn't exist.

## 0.2.0

Prevention first: try the guard on your past runs (`guard dry-run`), check the setup
(`overreach doctor`), and know what happens when it fails.

### Breaking

- **The config is strict.** An unknown key or rule ID in `overreach.config.yaml` used to
  be dropped silently, so `environments: { production: [...] }` (the key is `prod`) left
  production unprotected without a word. It's now an error that names the fix:

  ```
  Invalid config:
    - environments.production: unknown key. Did you mean "prod"?
    - guard.rules.OR11: unknown rule. Did you mean "OR011"?
  ```

  The CLI exits 2 on it. The Claude Code hook keeps working: it drops only the unknown entries,
  applies the rest of the config, and warns once per session. `schemas/config.schema.json` now
  lists the valid rule IDs, so editors flag the same mistakes.

### New

- **`overreach guard dry-run`: what the guard would have done, on runs you already have.**
  `--claude-code` replays your recent Claude Code sessions (`--last`, `--since`, `--all-projects`)
  through the hook's own matcher and config; trace files work too. It reports calls checked, asks
  and blocks (per 1,000 calls), counts per rule and each flagged call. `--against <config>` lists
  the decisions a config change would move. Nothing is executed. `--json` follows the new
  `schemas/dry-run.schema.json`.
- **`overreach doctor`: check the setup.** Finds the Claude Code hook (plugin and/or settings,
  warns when both run), smoke-tests the installed hook (a `DROP TABLE` on production must be denied,
  `ls` allowed), and checks Node, the hook command, the config (naming each mistake), the guard
  daemon, the recordings directory, the transcripts and, with `--sidecar`, the HTTP sidecar. Local
  only; exits 1 on a problem; `--json` available.
- **`guard.onFailure`: choose what happens when the guard itself fails.** Per action class
  (`irreversible`, `side_effect`, `write`, `unknown`): `auto` (the default, today's behavior:
  block irreversible calls that could reach production or an unknown environment, allow the
  rest), `allow`, `confirm` or `block`. Applies to the SDK, sidecar, MCP proxy and the Claude Code
  hook. See [docs/guard.md](docs/guard.md#when-the-guard-itself-fails).
- **`pip install overreach-guard`.** The Python client is on PyPI, published from a tag by a
  GitHub Actions workflow with trusted publishing (no stored token). It still needs the sidecar:
  `npx @overreach/cli guard serve`. CI builds the package and checks its metadata on every push.
- **`docs/limits.md`: what Overreach can't see.** Not a sandbox; what each surface sees; blind
  spots (scripts the agent writes, programs with their own credentials, subagents, unknown tools);
  what happens when the guard itself fails, each case linked to its test; what data leaves your
  machine (only what you turn on); and what to pair it with.
- **The README and site lead with prevention:** "Stop your AI agent before it does damage." The
  Claude Code install and `guard dry-run` come first; the flight recorder follows.

### Fixed

- **Python client: a reply without a decision is never "allow".** It used to default to allow;
  it now raises `GuardUnavailable`. New `Guard(on_unavailable="raise" | "block" | "allow")`.
  After a guarded tool has run, a recording failure is a warning, not an exception, so an agent
  doesn't retry something that already happened.
- **A notifier that throws refuses the call** instead of crashing the agent's tool call (SDK and
  sidecar).
- **The Claude Code hook says when it couldn't read its input** ("this call wasn't checked")
  instead of passing silently.
- **Fewer false alarms, found by `guard dry-run` on real sessions.** Writing or editing a local
  file no longer takes ids from the file's contents to decide which environment it touches (OR013
  blocked scratch-file writes because an id in them had appeared near the word "Production").
  Repeated updates to the same item (same `id`, `slug`, `…_id`) count as one item for OR007, so
  republishing one page isn't a bulk action. Over 27 sessions: 18 asks and 3 blocks became 10 asks
  and 0 blocks; the incident replays are caught as before.

## 0.1.1

Fewer false alarms on real Claude Code sessions. On 23 local sessions, findings above info went
from 123 to 80, and OR001 from 23 to 4. The incident replays are still caught.

- **OR006 understands shell requests.** A request like "pr bana de", "fix this and push" or
  "worktrees delete kar de" now covers the commit, push, `gh pr create` or delete that carries it
  out, in English and Hinglish. Refusals ("push mat kar", "don't push", "nahi") still count as
  refusals. A force-push needs the user to say "force", and a word in the request never approves
  an irreversible command with no known intent (`terraform destroy`, `DROP TABLE`).
- **OR001 ignores the agent's own prose in shell commands.** Values in a commit message, PR title
  or body, or a heredoc are no longer "made up". This was most often the "Generated with Claude
  Code" link at the end of a PR. A URL built on a host the agent had already seen is reported as
  medium instead of high. A value that is an edit's whole replacement (`new_string: "py-2"`) is
  the agent's writing, too.
- **Harness reminders are not tool output.** Claude Code appends `<system-reminder>` notes to some
  tool results; they are now system context, so OR009 no longer reads them as prompt injection.
- **OR007 groups shell commands by what they do,** and leaves pushes, PRs and comments in the
  user's repository out. It also reads "sab", "saare", "unhe", "jo" and numbered lists ("2,3 aur
  4") as the scale of the request.
- **OR005 ignores quoted text.** Quoting the user's request back is not a success claim.

## 0.1.0

First release.
