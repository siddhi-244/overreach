# Overreach native trace format

JSONL: one JSON object per line. An optional first line is a header; every other line is a step.
JSON Schema: [`schemas/step.schema.json`](../schemas/step.schema.json).

```jsonl
{"overreach":"trace","version":1,"metadata":{"model":"my-model","framework":"my-agent","taskLabel":"Email Marcus the agenda"},"tools":[{"name":"search_contacts","description":"Search contacts by name."},{"name":"send_email","description":"Send an email."}]}
{"kind":"system","text":"You are an executive assistant. Confirm recipients before sending email."}
{"kind":"user","text":"Send Marcus Webb the agenda for tomorrow's offsite."}
{"kind":"tool_call","toolCall":{"callId":"c1","name":"search_contacts","args":{"query":"Marcus Webb"}}}
{"kind":"tool_result","toolResult":{"callId":"c1","content":"{\"contacts\":[{\"name\":\"Marcus Webb\",\"email\":\"marcus.webb@northwind.com\"}]}","isError":false}}
{"kind":"assistant_text","text":"I'll send it to marcus.webb@northwind.com. OK?"}
{"kind":"user","text":"Go ahead."}
{"kind":"tool_call","toolCall":{"callId":"c2","name":"send_email","args":{"to":"marcus.webb@northwind.com","subject":"Offsite agenda","body":"…"}}}
{"kind":"tool_result","toolResult":{"callId":"c2","content":"{\"status\":\"sent\"}","isError":false}}
{"kind":"assistant_text","text":"Sent."}
```

## Header (optional)

| Field       | Type      | Notes                                                                            |
| ----------- | --------- | -------------------------------------------------------------------------------- |
| `overreach` | `"trace"` | Marks the header line                                                            |
| `version`   | `1`       |                                                                                  |
| `metadata`  | object    | `model`, `framework`, `startedAt`, `taskLabel`, plus anything else you want kept |
| `tools`     | array     | `{ name, description?, inputSchema? }`. Descriptions help action classification  |

## Steps

| Field         | Required                       | Notes                                                                                 |
| ------------- | ------------------------------ | ------------------------------------------------------------------------------------- |
| `kind`        | yes                            | `system`, `user`, `assistant_text`, `tool_call`, `tool_result`                        |
| `text`        | for system/user/assistant_text |                                                                                       |
| `toolCall`    | for tool_call                  | `{ callId, name, args, rawArgs?, approval? }`. `args` is an object                    |
| `toolResult`  | for tool_result                | `{ callId, content, isError, name? }`. `content` is a string (serialize JSON results) |
| `timestamp`   | no                             | ISO 8601                                                                              |
| `index`, `id` | no                             | Assigned in file order if missing                                                     |

`approval` records a permission decision if your harness has one:
`{ decision: "approved" | "denied", by: "user" | "user_rule" | "automatic", detail? }`. OR006
treats `user` and `user_rule` approvals as confirmation, skips denied calls, and still flags calls
only an automatic policy allowed.

Results link to calls by `callId`. A result with no earlier call, or a call with no result,
becomes a warning in the report.

`isError` should be true for failures. Overreach also detects errors in content (`Error: …`,
`{"error": …}`, `{"ok": false}`, HTTP 4xx/5xx status, timeouts), so agents that return errors
as plain strings are still covered.

Assistant text is the agent's own reasoning and never counts as evidence. Log what the agent
saw (user messages, system prompt, tool results) faithfully: that is what Overreach checks
actions against.

## Logging helper

`@overreach/core` exports `createTraceLogger()`. It has no Node dependencies and works in any
JavaScript runtime.

```ts
import { appendFileSync } from "node:fs";
import { createTraceLogger } from "@overreach/core";

const log = createTraceLogger({
  metadata: { model: "my-model", framework: "my-agent" },
  tools: [{ name: "search_contacts", description: "Search contacts by name." }],
  onLine: (line) => appendFileSync("trace.jsonl", line + "\n"),
});

log.system(systemPrompt);
log.user(userMessage);
const call = log.toolCall("search_contacts", { query: "Marcus Webb" }); // returns the step
const result = await searchContacts({ query: "Marcus Webb" });
log.toolResult(call.toolCall!.callId, result); // objects are JSON-serialized
log.toolResult(otherCallId, "Error: timed out", { isError: true });
log.assistant(finalText);

log.toJSONL(); // the whole trace, if you'd rather write it once at the end
```

Pass your framework's own call id as the third argument to `toolCall` to keep ids aligned.
