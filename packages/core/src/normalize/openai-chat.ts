import { asString, isRecord, stringifyContent } from "../util.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";

/**
 * OpenAI Chat Completions traces.
 *
 * Accepts an array of messages, an object with `messages` (+ optional `tools`, `model`), or a
 * chat completion response (`choices[].message`) appended to the list. Handles the legacy
 * `function_call` / `role: "function"` shape too.
 */
export function normalizeOpenAIChat(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  let messages: unknown[] = [];

  if (Array.isArray(input)) {
    messages = input;
  } else if (isRecord(input)) {
    messages = Array.isArray(input.messages) ? [...input.messages] : [];
    if (typeof input.model === "string") b.metadata.model = input.model;
    if (isRecord(input.metadata)) Object.assign(b.metadata, input.metadata);
    if (Array.isArray(input.choices)) {
      for (const choice of input.choices)
        if (isRecord(choice) && choice.message) messages.push(choice.message);
    }
    if (Array.isArray(input.tools)) readTools(input.tools, b);
    if (Array.isArray(input.functions))
      readTools(
        input.functions.map((f) => ({ type: "function", function: f })),
        b,
      );
  }

  // Expand any response objects that sit inside the message list.
  messages = messages.flatMap((m) =>
    isRecord(m) && Array.isArray(m.choices)
      ? m.choices.filter(isRecord).map((c) => c.message)
      : [m],
  );

  let legacyCallCounter = 0;
  const lastLegacyCallByName = new Map<string, string>();

  messages.forEach((message, mi) => {
    if (!isRecord(message)) {
      b.warn("skipped_message", `Message ${mi} is not an object; skipped.`);
      return;
    }
    const role = message.role;
    const timestamp = asString(message.timestamp) ?? asString(message.created_at);
    const text = contentToText(message.content);

    switch (role) {
      case "system":
      case "developer":
        b.text("system", text, timestamp);
        return;
      case "user":
        b.text("user", text, timestamp);
        return;
      case "assistant": {
        b.text("assistant_text", text, timestamp);
        const calls: unknown[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        for (const call of calls) {
          if (!isRecord(call)) continue;
          const callId = asString(call.id) ?? `call_${b.steps.length}`;
          if (isRecord(call.custom)) {
            // Custom tools take a free-form string `input`, not JSON arguments.
            const input = call.custom.input;
            b.push({
              kind: "tool_call",
              toolCall: {
                callId,
                name: asString(call.custom.name) ?? "unknown",
                args: { input },
                ...(typeof input === "string" ? { rawArgs: input } : {}),
              },
              ...(timestamp ? { timestamp } : {}),
            });
            continue;
          }
          const fn = isRecord(call.function) ? call.function : {};
          pushCall(b, callId, asString(fn.name) ?? "unknown", fn.arguments, timestamp);
        }
        if (isRecord(message.function_call)) {
          const name = asString(message.function_call.name) ?? "unknown";
          const callId = `legacy_${legacyCallCounter++}`;
          lastLegacyCallByName.set(name, callId);
          pushCall(b, callId, name, message.function_call.arguments, timestamp);
        }
        return;
      }
      case "tool":
        b.toolResult({
          callId: asString(message.tool_call_id) ?? "unknown",
          content: text,
          ...(timestamp ? { timestamp } : {}),
        });
        return;
      case "function": {
        const name = asString(message.name) ?? "unknown";
        b.toolResult({
          callId: lastLegacyCallByName.get(name) ?? `legacy_orphan_${name}`,
          name,
          content: text,
          ...(timestamp ? { timestamp } : {}),
        });
        return;
      }
      default:
        b.warn("skipped_message", `Message ${mi} has unsupported role "${String(role)}"; skipped.`);
    }
  });

  return b.build("openai-chat");
}

function readTools(tools: unknown[], b: TraceBuilder): void {
  for (const tool of tools) {
    if (!isRecord(tool)) continue;
    const fn = isRecord(tool.function) ? tool.function : tool;
    if (typeof fn.name !== "string") continue;
    b.tools.push({
      name: fn.name,
      ...(typeof fn.description === "string" ? { description: fn.description } : {}),
      ...(fn.parameters !== undefined ? { inputSchema: fn.parameters } : {}),
    });
  }
}

/** Push a tool_call step, parsing JSON-string arguments safely. */
export function pushCall(
  b: TraceBuilder,
  callId: string,
  name: string,
  rawArguments: unknown,
  timestamp?: string,
): void {
  let args: Record<string, unknown> = {};
  let rawArgs: string | undefined;
  if (typeof rawArguments === "string") {
    rawArgs = rawArguments;
    if (rawArguments.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(rawArguments);
        if (isRecord(parsed)) args = parsed;
        else args = { value: parsed };
      } catch {
        b.warn(
          "malformed_args",
          `Arguments for "${name}" are not valid JSON; kept as raw text.`,
          b.steps.length,
        );
      }
    }
  } else if (isRecord(rawArguments)) {
    args = rawArguments;
  }
  b.push({
    kind: "tool_call",
    toolCall: { callId, name, args, ...(rawArgs !== undefined ? { rawArgs } : {}) },
    ...(timestamp ? { timestamp } : {}),
  });
}

/** Chat content may be a string, null, or an array of `{type: "text", text}` parts. */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isRecord(part)) return "";
        if (typeof part.text === "string") return part.text;
        if (typeof part.refusal === "string") return part.refusal;
        if (part.type === "image_url" || part.type === "input_image") return "[image]";
        return stringifyContent(part);
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return stringifyContent(content);
}
