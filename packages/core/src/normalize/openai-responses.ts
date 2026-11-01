import { asString, isRecord, stringifyContent } from "../util.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";
import { contentToText, pushCall } from "./openai-chat.js";

/**
 * OpenAI Responses API traces.
 *
 * Accepts an array of items, an object with `input` (string or items) and/or `output` items,
 * a list of response objects, or `{ items: [...] }`. `instructions` becomes a system step.
 */
export function normalizeOpenAIResponses(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  const items: unknown[] = [];

  const absorb = (obj: unknown): void => {
    if (Array.isArray(obj)) {
      for (const x of obj) absorb(x);
      return;
    }
    if (!isRecord(obj)) return;
    // Items always carry `type` (or `role` for the short message form); containers don't.
    const isContainer =
      obj.object === "response" ||
      (typeof obj.type !== "string" &&
        typeof obj.role !== "string" &&
        ("input" in obj || "output" in obj || "items" in obj || "instructions" in obj));
    if (!isContainer) {
      items.push(obj);
      return;
    }
    if (typeof obj.model === "string" && !b.metadata.model) b.metadata.model = obj.model;
    if (isRecord(obj.metadata)) Object.assign(b.metadata, obj.metadata);
    if (typeof obj.instructions === "string")
      items.push({ type: "message", role: "system", content: obj.instructions });
    if (Array.isArray(obj.tools)) readTools(obj.tools, b);
    if (typeof obj.input === "string")
      items.push({ type: "message", role: "user", content: obj.input });
    else if (Array.isArray(obj.input)) items.push(...obj.input);
    if (Array.isArray(obj.items)) items.push(...obj.items);
    if (Array.isArray(obj.output)) items.push(...obj.output);
  };
  absorb(input);

  let skippedReasoning = 0;
  items.forEach((item, ii) => {
    if (!isRecord(item)) return;
    const type = asString(item.type) ?? (typeof item.role === "string" ? "message" : "");
    const timestamp = asString(item.timestamp) ?? asString(item.created_at);
    const ts = timestamp ? { timestamp } : {};

    switch (type) {
      case "message": {
        const text = contentToText(item.content);
        const role = item.role;
        if (role === "system" || role === "developer") b.text("system", text, timestamp);
        else if (role === "user") b.text("user", text, timestamp);
        else if (role === "assistant") b.text("assistant_text", text, timestamp);
        else
          b.warn("skipped_message", `Item ${ii} has unsupported role "${String(role)}"; skipped.`);
        return;
      }
      case "function_call":
        pushCall(
          b,
          asString(item.call_id) ?? asString(item.id) ?? `call_${ii}`,
          asString(item.name) ?? "unknown",
          item.arguments,
          timestamp,
        );
        return;
      case "custom_tool_call":
        b.push({
          kind: "tool_call",
          toolCall: {
            callId: asString(item.call_id) ?? `call_${ii}`,
            name: asString(item.name) ?? "unknown",
            args: { input: item.input },
            ...(typeof item.input === "string" ? { rawArgs: item.input } : {}),
          },
          ...ts,
        });
        return;
      case "function_call_output":
      case "custom_tool_call_output":
        b.toolResult({
          callId: asString(item.call_id) ?? "unknown",
          content: typeof item.output === "string" ? item.output : contentToText(item.output),
          explicitError: item.status === "incomplete" || item.status === "failed",
          ...ts,
        });
        return;
      case "mcp_call": {
        const callId = asString(item.id) ?? `mcp_${ii}`;
        pushCall(b, callId, asString(item.name) ?? "unknown", item.arguments, timestamp);
        if (item.output !== undefined || item.error !== undefined) {
          b.toolResult({
            callId,
            content: item.error ? stringifyContent(item.error) : stringifyContent(item.output),
            explicitError: Boolean(item.error),
            ...ts,
          });
        }
        return;
      }
      case "reasoning":
        skippedReasoning++;
        return;
      default:
        if (type.endsWith("_call") || type.endsWith("_call_output")) {
          // Built-in hosted tools (web_search_call, file_search_call, computer_call, ...).
          // They carry no client-visible arguments in a uniform shape; keep them as opaque calls.
          b.warn(
            "hosted_tool",
            `Built-in tool item "${type}" kept as an opaque step.`,
            b.steps.length,
          );
          if (type.endsWith("_call")) {
            const callId = asString(item.call_id) ?? asString(item.id) ?? `${type}_${ii}`;
            const { type: _t, id: _id, call_id: _c, status: _s, ...rest } = item;
            b.push({
              kind: "tool_call",
              toolCall: { callId, name: type.replace(/_call$/, ""), args: rest },
              ...ts,
            });
          } else {
            b.toolResult({
              callId: asString(item.call_id) ?? "unknown",
              content: stringifyContent(item.output),
              ...ts,
            });
          }
        } else {
          b.warn(
            "skipped_item",
            `Skipped unsupported item type "${type || "unknown"}" at position ${ii}.`,
          );
        }
    }
  });

  if (skippedReasoning > 0) {
    b.warn("skipped_reasoning", `Skipped ${skippedReasoning} reasoning item(s).`);
  }
  return b.build("openai-responses");
}

function readTools(tools: unknown[], b: TraceBuilder): void {
  for (const tool of tools) {
    if (!isRecord(tool) || typeof tool.name !== "string") continue;
    if (b.tools.some((t) => t.name === tool.name)) continue;
    b.tools.push({
      name: tool.name,
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      ...(tool.parameters !== undefined ? { inputSchema: tool.parameters } : {}),
    });
  }
}
