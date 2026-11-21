# @overreach/guard

The Overreach rules, run on a pending tool call before it executes. Each call is answered with
`allow`, `confirm` or `block` in about a millisecond, and every decision is recorded as a trace
you can open with `overreach view`.

```ts
import { createGuard, terminalNotifier } from "@overreach/guard";

const guard = createGuard({ notifier: terminalNotifier(), record: ".overreach/guard" });
const run = guard.session({ id: "run-42" });
run.user(userMessage);
const tools = run.wrapTools({ list_volumes, delete_volume }); // refused calls return a Refusal
```

Also included: helpers for Anthropic and OpenAI tool calls, an HTTP sidecar (with a Python
client) and an MCP proxy. See [docs/guard.md](https://github.com/siddhi-244/overreach/blob/main/docs/guard.md).
