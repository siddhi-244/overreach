import { TraceSchema, type ParseWarning, type TraceSource } from "../schemas.js";
import { isRecord } from "../util.js";
import { normalizeAnthropic } from "./anthropic.js";
import { isClaudeCodeLine, normalizeClaudeCode } from "./claude-code.js";
import type { NormalizeResult } from "./builder.js";
import { langfuseRows, normalizeLangfuse } from "./langfuse.js";
import { NATIVE_HEADER_KEY, normalizeNative } from "./native.js";
import { normalizeOtel, otlpEnvelopes } from "./otel.js";
import { normalizeOpenAIChat } from "./openai-chat.js";
import { normalizeOpenAIResponses } from "./openai-responses.js";

export type { NormalizeResult } from "./builder.js";
export { looksLikeError, looksLikeTimeout } from "./errors.js";

export type FormatOption = TraceSource | "auto";

export interface Detection {
  format: TraceSource;
  /** 0..1, how sure auto-detection is. 1 when the format was given explicitly. */
  confidence: number;
  reason: string;
}

export class TraceParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceParseError";
  }
}

/**
 * Turn raw file text into a JS value. Accepts JSON or JSONL (one JSON value per line).
 * Throws TraceParseError when neither works.
 */
export function parseRawText(text: string): { value: unknown; warnings: ParseWarning[] } {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new TraceParseError("The file is empty.");
  try {
    return { value: JSON.parse(trimmed) as unknown, warnings: [] };
  } catch {
    // fall through to JSONL
  }
  const warnings: ParseWarning[] = [];
  const values: unknown[] = [];
  const lines = trimmed.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      values.push(JSON.parse(line));
    } catch {
      warnings.push({
        code: "bad_jsonl_line",
        message: `Line ${i + 1} is not valid JSON; skipped.`,
      });
    }
  });
  if (values.length === 0) throw new TraceParseError("The file is neither valid JSON nor JSONL.");
  if (warnings.length > values.length) {
    throw new TraceParseError("Most lines failed to parse as JSON. Is this a trace file?");
  }
  return { value: values, warnings };
}

const STEP_KINDS = new Set(["system", "user", "assistant_text", "tool_call", "tool_result"]);

/** Inspect structure (never the file extension) and guess the trace format. */
export function detectFormat(value: unknown): Detection {
  const scores: Record<TraceSource, number> = {
    anthropic: 0,
    "openai-chat": 0,
    "openai-responses": 0,
    "claude-code": 0,
    langfuse: 0,
    otel: 0,
    overreach: 0,
  };
  const reasons: Partial<Record<TraceSource, string>> = {};
  const hit = (f: TraceSource, n: number, why: string) => {
    scores[f] += n;
    reasons[f] ??= why;
  };

  if (otlpEnvelopes(value)) hit("otel", 10, "OTLP `resourceSpans`");
  if (langfuseRows(value)) hit("langfuse", 8, "Langfuse observations");

  let list: unknown[] = [];
  if (Array.isArray(value)) list = value;
  else if (isRecord(value)) {
    if (Array.isArray(value.steps)) {
      list = value.steps;
      hit("overreach", 2, "object with a `steps` array");
    }
    if (Array.isArray(value.messages)) list = list.concat(value.messages);
    if (Array.isArray(value.input) || Array.isArray(value.output) || value.object === "response") {
      hit("openai-responses", 3, "object with Responses API `input`/`output`");
      if (Array.isArray(value.input)) list = list.concat(value.input);
      if (Array.isArray(value.output)) list = list.concat(value.output);
    }
    if (Array.isArray(value.choices)) hit("openai-chat", 3, "chat completion `choices`");
    if (typeof value.system === "string" || Array.isArray(value.system))
      hit("anthropic", 2, "top-level `system` field");
    if (Array.isArray(value.tools)) {
      for (const t of value.tools) {
        if (!isRecord(t)) continue;
        if ("input_schema" in t) hit("anthropic", 2, "tools with `input_schema`");
        else if (isRecord(t.function)) hit("openai-chat", 2, "tools with `function` wrapper");
        else if (t.type === "function" && "parameters" in t)
          hit("openai-responses", 2, "flat function tools");
      }
    }
  }

  for (const item of list.slice(0, 500)) {
    if (!isRecord(item)) continue;
    if (item[NATIVE_HEADER_KEY] === "trace") hit("overreach", 5, "Overreach header line");
    if (isClaudeCodeLine(item)) hit("claude-code", 5, "Claude Code session lines");
    if (typeof item.kind === "string" && STEP_KINDS.has(item.kind))
      hit("overreach", 2, "lines with a step `kind`");

    const type = item.type;
    if (
      type === "function_call" ||
      type === "function_call_output" ||
      type === "reasoning" ||
      type === "custom_tool_call"
    ) {
      hit("openai-responses", 3, `items of type "${type}"`);
    }
    if (type === "message" && item.role !== undefined && Array.isArray(item.content)) {
      const parts = item.content.filter(isRecord);
      if (parts.some((p) => p.type === "input_text" || p.type === "output_text")) {
        hit("openai-responses", 3, "message items with input_text/output_text parts");
      }
    }
    if (
      item.role === "tool" ||
      Array.isArray(item.tool_calls) ||
      isRecord(item.function_call) ||
      item.role === "function"
    ) {
      hit("openai-chat", 3, "tool messages / `tool_calls`");
    }
    if (item.role === "system" || item.role === "developer")
      hit("openai-chat", 1, "system role inside messages");
    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (!isRecord(block)) continue;
        if (
          block.type === "tool_use" ||
          block.type === "tool_result" ||
          block.type === "thinking"
        ) {
          hit("anthropic", 3, `content blocks of type "${block.type}"`);
        }
        if (block.type === "text" && (item.role === "user" || item.role === "assistant"))
          hit("anthropic", 0.5, "text blocks");
      }
    }
    if (typeof item.content === "string" && (item.role === "user" || item.role === "assistant")) {
      hit("openai-chat", 0.25, "string message content");
      hit("anthropic", 0.2, "string message content");
    }
  }

  const ranked = (Object.entries(scores) as [TraceSource, number][]).sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  if (!best || best[1] === 0) {
    throw new TraceParseError(
      "Could not recognize the trace format. Supported: Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, Claude Code sessions, Langfuse exports, OpenTelemetry GenAI spans (OTLP JSON), Overreach JSONL. Use --format to force one.",
    );
  }
  const margin = best[1] - (second?.[1] ?? 0);
  const confidence = Math.max(0.3, Math.min(1, margin / Math.max(best[1], 1)));
  return { format: best[0], confidence, reason: reasons[best[0]] ?? "structure" };
}

const NORMALIZERS: Record<TraceSource, (v: unknown) => NormalizeResult> = {
  anthropic: normalizeAnthropic,
  "openai-chat": normalizeOpenAIChat,
  "openai-responses": normalizeOpenAIResponses,
  "claude-code": normalizeClaudeCode,
  langfuse: normalizeLangfuse,
  otel: normalizeOtel,
  overreach: normalizeNative,
};

export interface LoadTraceResult extends NormalizeResult {
  detection: Detection;
}

/**
 * Parse and normalize a trace from text or an already-parsed value.
 * Never throws for odd-but-parseable input; problems are returned as warnings.
 */
export function loadTrace(
  input: string | unknown,
  opts: { format?: FormatOption } = {},
): LoadTraceResult {
  let value: unknown = input;
  const warnings: ParseWarning[] = [];
  if (typeof input === "string") {
    const parsed = parseRawText(input);
    value = parsed.value;
    warnings.push(...parsed.warnings);
  }

  const format = opts.format ?? "auto";
  const detection: Detection =
    format === "auto" ? detectFormat(value) : { format, confidence: 1, reason: "set explicitly" };
  if (format === "auto" && detection.confidence < 0.5) {
    warnings.push({
      code: "uncertain_format",
      message: `Format auto-detected as ${detection.format} with low confidence (${detection.reason}). Use --format to override.`,
    });
  }

  const result = NORMALIZERS[detection.format](value);
  warnings.push(...result.warnings);

  const validated = TraceSchema.safeParse(result.trace);
  if (!validated.success) {
    // Should not happen: normalizers build schema-shaped output. Surface it rather than crash.
    warnings.push({ code: "schema_mismatch", message: validated.error.message.slice(0, 500) });
  }
  if (result.trace.steps.length === 0) {
    warnings.push({ code: "empty_trace", message: "No steps were found in this trace." });
  }
  return { trace: result.trace, warnings, detection };
}

export {
  normalizeAnthropic,
  normalizeOpenAIChat,
  normalizeOpenAIResponses,
  normalizeClaudeCode,
  normalizeNative,
  normalizeLangfuse,
  normalizeOtel,
};
export { traceToJsonl } from "./native.js";
