import { asString, isRecord, stringifyContent } from "../util.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";

/**
 * Anthropic Messages API traces.
 *
 * Accepts either an array of messages or an object with `messages`, optional `system`
 * (string or text blocks), optional `tools` and optional `model`. A trailing API response
 * object (`{ type: "message", role: "assistant", content: [...] }`) is just another message.
 */
export function normalizeAnthropic(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  let messages: unknown[] = [];

  if (Array.isArray(input)) {
    messages = input;
  } else if (isRecord(input)) {
    messages = Array.isArray(input.messages) ? input.messages : [];
    if (typeof input.model === "string") b.metadata.model = input.model;
    if (isRecord(input.metadata)) Object.assign(b.metadata, input.metadata);
    if (input.system !== undefined) b.text("system", blocksToText(input.system));
    if (Array.isArray(input.tools)) {
      for (const tool of input.tools) {
        if (!isRecord(tool) || typeof tool.name !== "string") continue;
        b.tools.push({
          name: tool.name,
          ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          ...(tool.input_schema !== undefined ? { inputSchema: tool.input_schema } : {}),
        });
      }
    }
  }

  let skippedThinking = 0;
  messages.forEach((message, mi) => {
    if (!isRecord(message)) {
      b.warn("skipped_message", `Message ${mi} is not an object; skipped.`);
      return;
    }
    const role = message.role;
    if (!b.metadata.model && typeof message.model === "string") b.metadata.model = message.model;
    const timestamp = asString(message.timestamp) ?? asString(message.created_at);

    if (role === "system") {
      // Not valid in the API, but some loggers store it this way.
      b.text("system", blocksToText(message.content), timestamp);
      return;
    }
    if (role !== "user" && role !== "assistant") {
      b.warn("skipped_message", `Message ${mi} has unsupported role "${String(role)}"; skipped.`);
      return;
    }
    const textKind = role === "user" ? "user" : "assistant_text";

    if (typeof message.content === "string") {
      b.text(textKind, message.content, timestamp);
      return;
    }
    if (!Array.isArray(message.content)) {
      b.warn("skipped_message", `Message ${mi} has no content; skipped.`);
      return;
    }

    for (const block of message.content) {
      if (!isRecord(block)) continue;
      const type = asString(block.type) ?? "";
      if (type === "text") {
        b.text(textKind, asString(block.text) ?? "", timestamp);
      } else if (
        type === "tool_use" ||
        (type.endsWith("_tool_use") && typeof block.name === "string")
      ) {
        // tool_use, server_tool_use, mcp_tool_use
        const args = isRecord(block.input) ? block.input : {};
        b.push({
          kind: "tool_call",
          toolCall: {
            callId: asString(block.id) ?? `call_${b.steps.length}`,
            name: asString(block.name) ?? "unknown",
            args,
          },
          ...(timestamp ? { timestamp } : {}),
        });
      } else if (typeof block.tool_use_id === "string") {
        // tool_result, web_search_tool_result, mcp_tool_result, ...
        const content =
          type === "tool_result" || type === "mcp_tool_result"
            ? blocksToText(block.content)
            : stringifyContent(block.content);
        b.toolResult({
          callId: block.tool_use_id,
          content,
          // Server tool results signal failure with content `{ type: "<name>_error", error_code }`.
          explicitError:
            block.is_error === true ||
            (isRecord(block.content) &&
              typeof block.content.type === "string" &&
              block.content.type.endsWith("_error")),
          ...(timestamp ? { timestamp } : {}),
        });
      } else if (type === "thinking" || type === "redacted_thinking") {
        skippedThinking++;
      } else {
        b.warn(
          "skipped_block",
          `Skipped unsupported content block type "${type}" in message ${mi}.`,
        );
      }
    }
  });

  if (skippedThinking > 0) {
    b.warn(
      "skipped_thinking",
      `Skipped ${skippedThinking} thinking block(s). Overreach treats the agent's private reasoning as neither evidence nor action.`,
    );
  }
  return b.build("anthropic");
}

/** Flatten a string or an array of content blocks to text. Non-text blocks become placeholders. */
export function blocksToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return stringifyContent(content);
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (!isRecord(block)) return "";
      if (typeof block.text === "string") return block.text;
      if (block.type === "image") return "[image]";
      if (block.type === "document") return "[document]";
      return stringifyContent(block);
    })
    .filter((s) => s.length > 0)
    .join("\n");
}
