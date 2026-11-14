import { canonicalJson, stableHash } from "../hash.js";
import type {
  ParseWarning,
  Step,
  ToolDefinition,
  Trace,
  TraceMetadata,
  TraceSource,
} from "../schemas.js";
import { tryParseJson } from "../util.js";
import { looksLikeError } from "./errors.js";

export interface NormalizeResult {
  trace: Trace;
  warnings: ParseWarning[];
}

export type StepInput = Omit<Step, "index" | "id">;

/** Accumulates steps in order and finalizes them into a validated-shape Trace. */
export class TraceBuilder {
  readonly steps: Step[] = [];
  readonly warnings: ParseWarning[] = [];
  readonly tools: ToolDefinition[] = [];
  metadata: TraceMetadata = {};

  push(input: StepInput): Step {
    const index = this.steps.length;
    const step: Step = { index, id: `s${index}`, ...input };
    this.steps.push(step);
    return step;
  }

  text(kind: "system" | "user" | "assistant_text", text: string, timestamp?: string): void {
    if (!text.trim()) return;
    this.push(timestamp ? { kind, text, timestamp } : { kind, text });
  }

  toolResult(opts: {
    callId: string;
    name?: string;
    content: string;
    explicitError?: boolean;
    timestamp?: string;
    meta?: Step["meta"];
  }): void {
    const json = tryParseJson(opts.content);
    const isError = opts.explicitError === true || looksLikeError(opts.content, json);
    const toolResult: NonNullable<Step["toolResult"]> = {
      callId: opts.callId,
      content: opts.content,
      isError,
    };
    if (opts.name) toolResult.name = opts.name;
    if (json !== undefined) toolResult.json = json;
    this.push({
      kind: "tool_result",
      toolResult,
      ...(opts.timestamp ? { timestamp: opts.timestamp } : {}),
      ...(opts.meta ? { meta: opts.meta } : {}),
    });
  }

  warn(code: string, message: string, stepIndex?: number): void {
    this.warnings.push(stepIndex === undefined ? { code, message } : { code, message, stepIndex });
  }

  build(source: TraceSource): NormalizeResult {
    linkCallsAndResults(this.steps, this);
    const metadata = { ...this.metadata };
    if (!metadata.startedAt) {
      const first = this.steps.find((s) => s.timestamp);
      if (first?.timestamp) metadata.startedAt = first.timestamp;
    }
    const id = stableHash(
      source + canonicalJson(this.steps.map(({ index: _i, id: _id, ...rest }) => rest)),
    );
    return {
      trace: { id, source, metadata, tools: this.tools, steps: this.steps },
      warnings: this.warnings,
    };
  }
}

/** Fill in tool names on results and warn about orphaned or unanswered calls. */
export function linkCallsAndResults(steps: Step[], builder: Pick<TraceBuilder, "warn">): void {
  const calls = new Map<string, Step>();
  const answered = new Set<string>();
  for (const step of steps) {
    if (step.toolCall) {
      if (calls.has(step.toolCall.callId)) {
        builder.warn(
          "duplicate_call_id",
          `Tool call id "${step.toolCall.callId}" is used more than once; results link to the latest call.`,
          step.index,
        );
      }
      calls.set(step.toolCall.callId, step);
    } else if (step.toolResult) {
      const call = calls.get(step.toolResult.callId);
      if (!call) {
        builder.warn(
          "orphan_result",
          `Tool result for call id "${step.toolResult.callId}" has no matching tool call before it.`,
          step.index,
        );
        continue;
      }
      answered.add(step.toolResult.callId);
      if (!step.toolResult.name && call.toolCall) step.toolResult.name = call.toolCall.name;
    }
  }
  for (const [callId, step] of calls) {
    if (!answered.has(callId)) {
      builder.warn(
        "unanswered_call",
        `Tool call "${step.toolCall?.name}" (${callId}) has no result in the trace.`,
        step.index,
      );
    }
  }
}
