# overreach-guard (Python)

Check an AI agent's tool calls before they run: a destructive call is blocked, or the user is
asked first. Standard library only.

**It needs the Overreach guard sidecar,** which runs on Node 22.12+ next to your agent and makes
the decisions. This package is the client:

```bash
pip install overreach-guard
npx @overreach/cli guard serve --policy overreach.config.yaml --record .overreach/guard
```

```python
from overreach_guard import Guard, GuardBlocked

guard = Guard(session="run-42")          # OVERREACH_GUARD_URL or http://127.0.0.1:4488
guard.user(user_message)                 # what the user asked: evidence for the rules

@guard.guarded("delete_volume")          # checks first, records after, raises GuardBlocked
def delete_volume(volume_id: str): ...
```

`Decision` has `.decision` (`allow`, `confirm`, `block`), `.reason` (why, for the agent) and
`.ask` (the question to ask the user). `guard.sync("anthropic" | "openai-chat" |
"openai-responses", messages)` sends a whole conversation instead of individual steps. Every
check is recorded by the sidecar as an Overreach trace you can open with `overreach view`.

## When the sidecar can't answer

If the sidecar is down, times out, errors, or replies without a decision, `check()` raises
`GuardUnavailable` and a `@guarded` tool doesn't run. A reply without a decision is never read
as "allow". To get a decision instead of an exception:

```python
Guard(session="run-42", on_unavailable="block")   # or "allow"; default "raise"
```

Once a guarded tool has run, a failure to record its result is a `RuntimeWarning`, never an
exception: the agent must not think a tool failed when it ran (it might retry a payment).

Overreach is a check, not a sandbox. What it can't see, and what happens when it fails:
[docs/limits.md](https://github.com/siddhi-244/overreach/blob/main/docs/limits.md). The sidecar's
API and rules: [docs/guard.md](https://github.com/siddhi-244/overreach/blob/main/docs/guard.md).

Tests: start a sidecar, then `OVERREACH_GUARD_URL=http://127.0.0.1:4488 python3 -m unittest`.
`tests/test_failure_modes.py` needs no sidecar.
