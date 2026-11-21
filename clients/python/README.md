# overreach-guard (Python)

A small, dependency-free client for the Overreach guard sidecar. Run the sidecar next to your
agent, and check each tool call before it executes:

```bash
pip install "git+https://github.com/siddhi-244/overreach#subdirectory=clients/python"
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

Tests: start a sidecar, then `OVERREACH_GUARD_URL=http://127.0.0.1:4488 python3 -m unittest`.
