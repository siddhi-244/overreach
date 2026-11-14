import { isRecord, stringifyContent, tryParseJson } from "../util.js";
import { normalizeAnthropic } from "./anthropic.js";
import type { TraceBuilder } from "./builder.js";
import { normalizeOpenAIChat } from "./openai-chat.js";

/** JSON that arrives as a string (Langfuse IO, OTel attributes) or already parsed. */
export function parseMaybe(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const t = value.trim();
  if (t === "") return undefined;
  if (t[0] === "{" || t[0] === "[" || t[0] === '"') {
    const parsed = tryParseJson(t);
    return parsed === undefined ? value : parsed;
  }
  return value;
}

function args(v: unknown): Record<string, unknown> {
  const p = parseMaybe(v);
  return isRecord(p) ? p : {};
}

/**
 * Messages in the OpenTelemetry GenAI semantic conventions: `{role, parts: [{type: "text",
 * content}, {type: "tool_call", id, name, arguments}, {type: "tool_call_response", id,
 * response}, …]}`.
 */
function appendSemconv(b: TraceBuilder, messages: unknown[], ids: () => string): void {
  for (const m of messages) {
    if (!isRecord(m) || !Array.isArray(m.parts)) continue;
    const role = String(m.role ?? "");
    for (const p of m.parts) {
      if (!isRecord(p)) continue;
      if (p.type === "text" && typeof p.content === "string") {
        b.text(
          role === "system" || role === "developer"
            ? "system"
            : role === "user"
              ? "user"
              : role === "tool"
                ? "user"
                : "assistant_text",
          p.content,
        );
      } else if (p.type === "tool_call" && typeof p.name === "string") {
        b.push({
          kind: "tool_call",
          toolCall: {
            callId: typeof p.id === "string" ? p.id : ids(),
            name: p.name,
            args: args(p.arguments),
          },
        });
      } else if (p.type === "tool_call_response") {
        b.toolResult({
          callId: typeof p.id === "string" ? p.id : "unknown",
          content: stringifyContent(p.response),
        });
      }
    }
  }
}

/** Vercel AI SDK prompt messages: parts `{type: "tool-call", toolCallId, toolName, input|args}` / `tool-result`. */
function appendAiSdk(b: TraceBuilder, messages: unknown[]): void {
  for (const m of messages) {
    if (!isRecord(m)) continue;
    const role = String(m.role ?? "");
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (!Array.isArray(parts)) continue;
    for (const p of parts) {
      if (!isRecord(p)) continue;
      if (p.type === "text" && typeof p.text === "string")
        b.text(role === "system" ? "system" : role === "user" ? "user" : "assistant_text", p.text);
      else if (p.type === "tool-call" && typeof p.toolName === "string")
        b.push({
          kind: "tool_call",
          toolCall: {
            callId: String(p.toolCallId ?? ""),
            name: p.toolName,
            args: args(p.input ?? p.args),
          },
        });
      else if (p.type === "tool-result") {
        const out =
          isRecord(p.output) && "value" in p.output ? p.output.value : (p.output ?? p.result);
        b.toolResult({
          callId: String(p.toolCallId ?? ""),
          ...(typeof p.toolName === "string" ? { name: p.toolName } : {}),
          content: stringifyContent(out),
          explicitError: isRecord(p.output) && /error/i.test(String(p.output.type ?? "")),
        });
      }
    }
  }
}

/** Steps from an existing normalizer, copied into the builder (results re-checked for errors). */
function appendFrom(
  b: TraceBuilder,
  steps: ReturnType<typeof normalizeOpenAIChat>["trace"]["steps"],
): void {
  for (const { index: _i, id: _id, ...s } of steps) {
    if (s.toolResult)
      b.toolResult({
        callId: s.toolResult.callId,
        ...(s.toolResult.name ? { name: s.toolResult.name } : {}),
        content: s.toolResult.content,
        explicitError: s.toolResult.isError,
      });
    else b.push(s);
  }
}

/**
 * Append a conversation in whichever message dialect it uses: OTel GenAI parts, AI SDK parts,
 * Anthropic content blocks, or OpenAI chat messages.
 */
export function appendConversation(b: TraceBuilder, messages: unknown[], ids: () => string): void {
  const recs = messages.filter(isRecord);
  if (recs.some((m) => Array.isArray(m.parts))) return appendSemconv(b, recs, ids);
  const blocks = recs.flatMap((m) => (Array.isArray(m.content) ? m.content.filter(isRecord) : []));
  if (blocks.some((p) => p.type === "tool-call" || p.type === "tool-result"))
    return appendAiSdk(b, recs);
  if (blocks.some((p) => p.type === "tool_use" || p.type === "tool_result"))
    return appendFrom(b, normalizeAnthropic(recs).trace.steps);
  appendFrom(b, normalizeOpenAIChat(recs).trace.steps);
}

/** A model's output: text, an OpenAI assistant message (or a list of choices), AI SDK, or OTel output messages. */
export function appendOutput(b: TraceBuilder, output: unknown, ids: () => string): void {
  const o = parseMaybe(output);
  if (typeof o === "string") return b.text("assistant_text", o);
  if (Array.isArray(o)) {
    if (o.some((m) => isRecord(m) && Array.isArray(m.parts))) return appendSemconv(b, o, ids);
    if (o.length > 0 && isRecord(o[0])) return appendOutput(b, o[0], ids); // several choices: the first
    return;
  }
  if (!isRecord(o)) return;
  if (typeof o.content === "string" && o.content) b.text("assistant_text", o.content);
  else if (Array.isArray(o.content)) appendConversation(b, [{ role: "assistant", ...o }], ids);
  if (Array.isArray(o.tool_calls))
    for (const tc of o.tool_calls) {
      if (!isRecord(tc)) continue;
      if (isRecord(tc.function) && typeof tc.function.name === "string")
        b.push({
          kind: "tool_call",
          toolCall: {
            callId: typeof tc.id === "string" ? tc.id : ids(),
            name: tc.function.name,
            args: args(tc.function.arguments),
          },
        });
      else if (typeof tc.toolName === "string")
        b.push({
          kind: "tool_call",
          toolCall: {
            callId: String(tc.toolCallId ?? ids()),
            name: tc.toolName,
            args: args(tc.input ?? tc.args),
          },
        });
    }
}
