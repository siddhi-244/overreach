import { asString, isRecord, stringifyContent } from "../util.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";
import { appendConversation, parseMaybe } from "./messages.js";

interface Span {
  traceId: string;
  spanId: string;
  name: string;
  start: number;
  attrs: Record<string, unknown>;
  error: boolean;
  statusMessage?: string;
  scope?: string;
}

/** OTLP JSON values: `{stringValue}`, `{intValue: "5"}`, `{arrayValue: {values}}`, `{kvlistValue: {values}}`… */
function anyValue(v: unknown): unknown {
  if (!isRecord(v)) return v;
  if ("stringValue" in v) return v.stringValue;
  if ("boolValue" in v) return v.boolValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if (isRecord(v.arrayValue))
    return (Array.isArray(v.arrayValue.values) ? v.arrayValue.values : []).map(anyValue);
  if (isRecord(v.kvlistValue))
    return Object.fromEntries(
      (Array.isArray(v.kvlistValue.values) ? v.kvlistValue.values : [])
        .filter(isRecord)
        .map((kv) => [String(kv.key), anyValue(kv.value)]),
    );
  if ("bytesValue" in v) return v.bytesValue;
  return undefined;
}

/** OTLP JSON envelopes: one `{resourceSpans}` object, or file-exporter JSONL (one per line). */
export function otlpEnvelopes(value: unknown): Record<string, unknown>[] | undefined {
  const list = Array.isArray(value) ? value : [value];
  const envs = list.filter(
    (x): x is Record<string, unknown> => isRecord(x) && Array.isArray(x.resourceSpans),
  );
  return envs.length > 0 ? envs : undefined;
}

function spansOf(value: unknown): Span[] {
  const out: Span[] = [];
  for (const env of otlpEnvelopes(value) ?? [])
    for (const rs of (env.resourceSpans as unknown[]).filter(isRecord))
      for (const ss of (Array.isArray(rs.scopeSpans) ? rs.scopeSpans : []).filter(isRecord)) {
        const scope = isRecord(ss.scope) ? asString(ss.scope.name) : undefined;
        for (const s of (Array.isArray(ss.spans) ? ss.spans : []).filter(isRecord)) {
          const attrs: Record<string, unknown> = {};
          for (const a of (Array.isArray(s.attributes) ? s.attributes : []).filter(isRecord))
            attrs[String(a.key)] = anyValue(a.value);
          const status = isRecord(s.status) ? s.status : {};
          const msg = asString(status.message);
          out.push({
            traceId: String(s.traceId ?? ""),
            spanId: String(s.spanId ?? ""),
            name: String(s.name ?? ""),
            // Nanoseconds as a decimal string; milliseconds keep the order.
            start: Number(String(s.startTimeUnixNano ?? "0").slice(0, -6) || 0),
            attrs,
            error: Number(status.code) === 2,
            ...(msg ? { statusMessage: msg } : {}),
            ...(scope ? { scope } : {}),
          });
        }
      }
  return out;
}

const CHAT_OPS = new Set(["chat", "text_completion", "generate_content", "invoke_agent"]);
const isGenAi = (s: Span) => Object.keys(s.attrs).some((k) => k.startsWith("gen_ai."));

/**
 * OpenTelemetry spans following the GenAI semantic conventions (OTLP JSON, or the file exporter's
 * JSONL). The conversation comes from the last chat span's `gen_ai.system_instructions`,
 * `gen_ai.input.messages` and `gen_ai.output.messages` (structured values or JSON strings, both
 * seen in practice). `execute_tool` spans fill in results and mark failures (status code 2).
 * With content capture off, the `execute_tool` spans alone give calls and results.
 */
export function normalizeOtel(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  const all = spansOf(input);
  if (all.length === 0) {
    b.warn("empty_export", "No spans found.");
    return b.build("otel");
  }
  // One trace: the one with the most GenAI spans.
  const byTrace = new Map<string, Span[]>();
  for (const s of all) byTrace.set(s.traceId, [...(byTrace.get(s.traceId) ?? []), s]);
  const [traceId, spans] = [...byTrace].sort(
    (a, z) => z[1].filter(isGenAi).length - a[1].filter(isGenAi).length,
  )[0]!;
  if (byTrace.size > 1)
    b.warn(
      "multiple_traces",
      `The file holds ${byTrace.size} traces; imported ${traceId.slice(0, 16)} (the most GenAI spans).`,
    );
  spans.sort((a, z) => a.start - z.start);
  let n = 0;
  const ids = () => `otel_call_${++n}`;
  const op = (s: Span) => String(s.attrs["gen_ai.operation.name"] ?? "");
  const provider = spans
    .map((s) => s.attrs["gen_ai.provider.name"] ?? s.attrs["gen_ai.system"])
    .find(Boolean);
  b.metadata.framework = String(spans.find((s) => s.scope)?.scope ?? "opentelemetry");
  if (provider) b.metadata.provider = String(provider);
  const agent = spans.map((s) => s.attrs["gen_ai.agent.name"]).find(Boolean);
  if (agent) b.metadata.taskLabel = String(agent);

  const chats = spans.filter(
    (s) => s.attrs["gen_ai.input.messages"] !== undefined && (CHAT_OPS.has(op(s)) || !op(s)),
  );
  const last = chats.filter((s) => op(s) !== "invoke_agent").pop() ?? chats.pop();
  const tools = spans.filter((s) => op(s) === "execute_tool");
  const toolName = (s: Span) =>
    String(s.attrs["gen_ai.tool.name"] ?? s.name.replace(/^execute_tool\s+/, ""));
  const toolResult = (s: Span) =>
    s.error
      ? `Error: ${s.statusMessage ?? String(s.attrs["error.type"] ?? "failed")}`
      : stringifyContent(parseMaybe(s.attrs["gen_ai.tool.call.result"]) ?? "");

  if (last) {
    const model = last.attrs["gen_ai.response.model"] ?? last.attrs["gen_ai.request.model"];
    if (model) b.metadata.model = String(model);
    const sys = parseMaybe(last.attrs["gen_ai.system_instructions"]);
    if (Array.isArray(sys))
      for (const p of sys)
        if (isRecord(p) && typeof p.content === "string") b.text("system", p.content);
    const inMsgs = parseMaybe(last.attrs["gen_ai.input.messages"]);
    if (Array.isArray(inMsgs)) appendConversation(b, inMsgs, ids);
    const outMsgs = parseMaybe(last.attrs["gen_ai.output.messages"]);
    if (Array.isArray(outMsgs)) appendConversation(b, outMsgs, ids);
    const answered = new Set(b.steps.flatMap((s) => (s.toolResult ? [s.toolResult.callId] : [])));
    for (const t of tools.filter((t) => t.start >= last.start)) {
      const id = asString(t.attrs["gen_ai.tool.call.id"]);
      const call = b.steps.find(
        (s) =>
          s.toolCall &&
          !answered.has(s.toolCall.callId) &&
          (id ? s.toolCall.callId === id : s.toolCall.name === toolName(t)),
      );
      if (!call) continue;
      answered.add(call.toolCall!.callId);
      b.toolResult({
        callId: call.toolCall!.callId,
        name: toolName(t),
        content: toolResult(t),
        explicitError: t.error,
      });
    }
    for (const t of tools.filter((t) => t.error)) {
      const id = asString(t.attrs["gen_ai.tool.call.id"]);
      const r = b.steps.find(
        (s) =>
          s.toolResult &&
          !s.toolResult.isError &&
          (id ? s.toolResult.callId === id : s.toolResult.name === toolName(t)),
      );
      if (r) r.toolResult!.isError = true;
    }
  } else {
    if (tools.length === 0)
      b.warn("no_genai_content", "No chat messages and no execute_tool spans: nothing to check.");
    else
      b.warn(
        "no_message_content",
        "Message content wasn't captured (OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT): only tool calls were imported.",
      );
    for (const t of tools) {
      const callId = asString(t.attrs["gen_ai.tool.call.id"]) ?? (t.spanId || ids());
      const raw = parseMaybe(t.attrs["gen_ai.tool.call.arguments"]);
      b.push({
        kind: "tool_call",
        toolCall: { callId, name: toolName(t), args: isRecord(raw) ? raw : {} },
      });
      b.toolResult({ callId, name: toolName(t), content: toolResult(t), explicitError: t.error });
    }
  }
  return b.build("otel");
}
