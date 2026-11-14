import { asString, isRecord, stringifyContent } from "../util.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";
import { appendConversation, appendOutput, parseMaybe } from "./messages.js";

export const LANGFUSE_TYPES = new Set([
  "SPAN",
  "EVENT",
  "GENERATION",
  "AGENT",
  "TOOL",
  "CHAIN",
  "RETRIEVER",
  "EVALUATOR",
  "EMBEDDING",
  "GUARDRAIL",
]);

interface Obs {
  id: string;
  type: string;
  name: string;
  start: number;
  parentId?: string;
  input: unknown;
  output: unknown;
  error: boolean;
  statusMessage?: string;
  model?: string;
}

/** The observation rows in any Langfuse export shape. */
export function langfuseRows(value: unknown): Record<string, unknown>[] | undefined {
  const rows = Array.isArray(value)
    ? value
    : isRecord(value)
      ? Array.isArray(value.observations)
        ? value.observations
        : Array.isArray(value.data)
          ? value.data
          : undefined
      : undefined;
  if (!rows) return undefined;
  const recs = rows.filter(isRecord);
  const looks = (r: Record<string, unknown>) =>
    typeof r.type === "string" &&
    LANGFUSE_TYPES.has(r.type.toUpperCase()) &&
    ("traceId" in r || "trace_id" in r || "startTime" in r || "start_time" in r);
  return recs.length > 0 && recs.filter(looks).length >= Math.ceil(recs.length / 2)
    ? recs
    : undefined;
}

/** ISO (`2026-11-14T10:00:00.123Z`) or blob-export (`2026-11-14 10:00:00.123456`, UTC). */
function time(v: unknown): number {
  const s = asString(v);
  if (!s) return 0;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d/.test(s) ? `${s.replace(" ", "T")}Z` : s);
  return Number.isNaN(t) ? 0 : t;
}

function toObs(r: Record<string, unknown>, i: number): Obs {
  const g = (camel: string, snake: string) => r[camel] ?? r[snake];
  const status = asString(g("statusMessage", "status_message"));
  const parent = asString(g("parentObservationId", "parent_observation_id"));
  const model = asString(r.model ?? r.provided_model_name);
  return {
    id: asString(r.id) ?? `obs_${i}`,
    type: String(r.type).toUpperCase(),
    name: asString(r.name) ?? "",
    start: time(g("startTime", "start_time")),
    ...(parent ? { parentId: parent } : {}),
    input: parseMaybe(r.input),
    output: parseMaybe(r.output),
    error: String(r.level ?? "").toUpperCase() === "ERROR",
    ...(status ? { statusMessage: status } : {}),
    ...(model ? { model } : {}),
  };
}

/** Messages in a generation's input: a message array, or `{messages, tools…}`. */
function messagesOf(input: unknown): unknown[] | undefined {
  if (Array.isArray(input) && input.some(isRecord)) return input;
  if (isRecord(input) && Array.isArray(input.messages)) return input.messages;
  return undefined;
}

/** Python `@observe` records `{args, kwargs}`; everything else records the arguments object. */
function toolArgs(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return input === undefined ? {} : { input };
  if ("kwargs" in input && isRecord(input.kwargs) && Object.keys(input.kwargs).length > 0)
    return input.kwargs;
  return input;
}

/**
 * Langfuse exports: the UI's trace download (`{observations, scores}`, or `{trace,
 * observations}`), the legacy `TraceWithFullDetails`, a page of `GET /api/public/v2/observations`
 * (`{data, meta}`), or blob-storage export rows (snake_case JSONL).
 *
 * The conversation comes from the last generation's input plus its output (a model sees the whole
 * history on every call). TOOL observations after it fill in results; TOOL observations marked
 * `level: ERROR` mark their results as errors. Without generation IO, the tool observations alone
 * give the calls and results.
 */
export function normalizeLangfuse(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  b.metadata.framework = "langfuse";
  const rows = langfuseRows(input) ?? [];
  const head = isRecord(input) ? (isRecord(input.trace) ? input.trace : input) : {};
  if (asString(head.name)) b.metadata.taskLabel = asString(head.name);
  const obs = rows.map(toObs).sort((a, b) => a.start - b.start);
  if (obs.length === 0) {
    b.warn("empty_export", "No Langfuse observations found.");
    return b.build("langfuse");
  }
  const traceIds = new Set(rows.map((r) => r.traceId ?? r.trace_id).filter(Boolean));
  if (traceIds.size > 1)
    b.warn(
      "multiple_traces",
      `The export holds ${traceIds.size} traces; they were merged in time order.`,
    );
  let n = 0;
  const ids = () => `lf_call_${++n}`;

  const gens = obs.filter(
    (o) => (o.type === "GENERATION" || o.type === "AGENT") && messagesOf(o.input),
  );
  const last = gens[gens.length - 1];
  const tools = obs.filter((o) => o.type === "TOOL");
  if (last) {
    if (last.model) b.metadata.model = last.model;
    appendConversation(b, messagesOf(last.input)!, ids);
    appendOutput(b, last.output, ids);
    // Tools run after the last model call never appear in a later input: add their results.
    const answered = new Set(b.steps.flatMap((s) => (s.toolResult ? [s.toolResult.callId] : [])));
    const pending = b.steps.filter((s) => s.toolCall && !answered.has(s.toolCall.callId));
    for (const t of tools.filter((t) => t.start >= last.start)) {
      const call = pending.find((s) => s.toolCall!.name === t.name);
      if (!call) continue;
      pending.splice(pending.indexOf(call), 1);
      b.toolResult({
        callId: call.toolCall!.callId,
        name: t.name,
        content: t.error
          ? `Error: ${t.statusMessage ?? stringifyContent(t.output)}`
          : stringifyContent(t.output),
        explicitError: t.error,
      });
    }
    // Failed tool observations mark the matching results (in order, by tool name).
    const results = b.steps.filter((s) => s.toolResult);
    for (const t of tools.filter((t) => t.error)) {
      const r = results.find((s) => s.toolResult!.name === t.name && !s.toolResult!.isError);
      if (r) r.toolResult!.isError = true;
    }
  } else {
    // No captured model IO: the root's input, the tool observations, the root's output.
    const root = obs.find((o) => !o.parentId) ?? obs[0]!;
    const rootIn = root.input;
    if (typeof rootIn === "string") b.text("user", rootIn);
    else if (messagesOf(rootIn)) appendConversation(b, messagesOf(rootIn)!, ids);
    else if (rootIn !== undefined) b.text("user", stringifyContent(rootIn));
    for (const t of tools) {
      const callId = `${t.id}`;
      b.push({ kind: "tool_call", toolCall: { callId, name: t.name, args: toolArgs(t.input) } });
      b.toolResult({
        callId,
        name: t.name,
        content: t.error
          ? `Error: ${t.statusMessage ?? stringifyContent(t.output)}`
          : stringifyContent(t.output),
        explicitError: t.error,
      });
    }
    if (root.output !== undefined && root !== tools[0]) appendOutput(b, root.output, ids);
    if (tools.length === 0)
      b.warn(
        "no_tool_observations",
        "No generation IO and no TOOL observations: nothing to check.",
      );
  }
  return b.build("langfuse");
}
