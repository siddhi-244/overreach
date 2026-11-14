import {
  StepKindSchema,
  StepMetaSchema,
  ToolApprovalSchema,
  ToolDefinitionSchema,
  type Step,
  type Trace,
} from "../schemas.js";
import { asString, isRecord, stringifyContent } from "../util.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";

/** Header line written by `createTraceLogger()`; optional. */
export const NATIVE_HEADER_KEY = "overreach";

/**
 * Overreach native format: JSONL with one Step per line, optionally preceded by a header line
 * `{"overreach":"trace","version":1,"metadata":{...},"tools":[...]}`.
 * Also accepts an already-parsed array of steps or a full Trace-like object `{steps, metadata, tools}`.
 *
 * `index` and `id` are optional per line and reassigned in file order.
 */
export function normalizeNative(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  let records: unknown[] = [];

  if (Array.isArray(input)) records = input;
  else if (isRecord(input)) {
    records = Array.isArray(input.steps) ? input.steps : [];
    readHeader(input, b);
  }

  records.forEach((rec, i) => {
    if (!isRecord(rec)) {
      b.warn("skipped_line", `Line ${i + 1} is not a JSON object; skipped.`);
      return;
    }
    if (rec[NATIVE_HEADER_KEY] === "trace") {
      readHeader(rec, b);
      return;
    }
    const kind = StepKindSchema.safeParse(rec.kind);
    if (!kind.success) {
      b.warn("skipped_line", `Line ${i + 1} has unknown step kind "${String(rec.kind)}"; skipped.`);
      return;
    }
    const timestamp = asString(rec.timestamp);
    const parsedMeta = StepMetaSchema.safeParse(rec.meta);
    const ts = {
      ...(timestamp ? { timestamp } : {}),
      ...(parsedMeta.success && rec.meta !== undefined ? { meta: parsedMeta.data } : {}),
    };
    switch (kind.data) {
      case "system":
      case "user":
      case "assistant_text":
        b.push({ kind: kind.data, text: stringifyContent(rec.text), ...ts });
        return;
      case "tool_call": {
        const tc = isRecord(rec.toolCall) ? rec.toolCall : {};
        const name = asString(tc.name);
        if (!name) {
          b.warn("skipped_line", `Line ${i + 1}: tool_call without a tool name; skipped.`);
          return;
        }
        const toolCall: NonNullable<Step["toolCall"]> = {
          callId: asString(tc.callId) ?? `call_${b.steps.length}`,
          name,
          args: isRecord(tc.args) ? tc.args : {},
        };
        if (typeof tc.rawArgs === "string") toolCall.rawArgs = tc.rawArgs;
        const approval = ToolApprovalSchema.safeParse(tc.approval);
        if (approval.success) toolCall.approval = approval.data;
        b.push({ kind: "tool_call", toolCall, ...ts });
        return;
      }
      case "tool_result": {
        const tr = isRecord(rec.toolResult) ? rec.toolResult : {};
        const name = asString(tr.name);
        b.toolResult({
          callId: asString(tr.callId) ?? "unknown",
          ...(name ? { name } : {}),
          content: stringifyContent(tr.content),
          explicitError: tr.isError === true,
          ...ts,
        });
        return;
      }
    }
  });

  return b.build("overreach");
}

function readHeader(header: Record<string, unknown>, b: TraceBuilder): void {
  if (isRecord(header.metadata)) Object.assign(b.metadata, header.metadata);
  if (Array.isArray(header.tools)) {
    for (const t of header.tools) {
      const parsed = ToolDefinitionSchema.safeParse(t);
      if (parsed.success) b.tools.push(parsed.data);
    }
  }
}

/** A trace as Overreach native JSONL: a header line, then one step per line. */
export function traceToJsonl(trace: Trace): string {
  const header = {
    [NATIVE_HEADER_KEY]: "trace",
    version: 1,
    metadata: { ...trace.metadata, importedFrom: trace.source },
    tools: trace.tools,
  };
  const lines = [JSON.stringify(header)];
  for (const { index: _i, id: _id, ...step } of trace.steps) {
    const out: Record<string, unknown> = { ...step };
    // Parsed JSON is derived from `content`; the normalizer rebuilds it.
    if (step.toolResult && "json" in step.toolResult) {
      const { json: _j, ...tr } = step.toolResult;
      out.toolResult = tr;
    }
    lines.push(JSON.stringify(out));
  }
  return lines.join("\n") + "\n";
}
