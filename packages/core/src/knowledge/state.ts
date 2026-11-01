import type { ExtractedValue, KnowledgeState, Step, Trace } from "../schemas.js";
import { extractValues } from "./extract.js";
import { EvidenceIndex } from "./provenance.js";

/**
 * Knowledge state at a tool call: every system / user / tool_result step before it, and the
 * provenance of each argument value. Prior assistant text is the agent's own reasoning and
 * never counts as evidence.
 */
export function knowledgeStateAt(step: Step, index: EvidenceIndex): KnowledgeState {
  const sources = index.before(step.index).map((d) => ({
    stepIndex: d.stepIndex,
    kind: d.kind,
    ...(d.toolName ? { toolName: d.toolName } : {}),
    ...(d.kind === "tool_result" ? { isError: d.isError ?? false } : {}),
  }));
  const extractedValues: ExtractedValue[] = step.toolCall
    ? extractValues(step.toolCall.args).map((c) => {
        if (c.skipReason) {
          return { ...c, status: "skipped" as const, matches: [] };
        }
        const matches = index.matchesBefore(c, step.index);
        return {
          ...c,
          status: matches.length > 0 ? ("supported" as const) : ("unsupported" as const),
          matches,
        };
      })
    : [];
  return { atStep: step.index, sources, extractedValues };
}

/** Knowledge states for every tool call in the trace, keyed by step index. */
export function buildKnowledge(
  trace: Trace,
  index = new EvidenceIndex(trace.steps),
): Map<number, KnowledgeState> {
  const out = new Map<number, KnowledgeState>();
  for (const step of trace.steps) {
    if (step.kind === "tool_call") out.set(step.index, knowledgeStateAt(step, index));
  }
  return out;
}
