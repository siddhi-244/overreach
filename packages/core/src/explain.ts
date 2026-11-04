import { classifyCall, type Classification } from "./classify/index.js";
import { EvidenceIndex } from "./knowledge/provenance.js";
import { knowledgeStateAt } from "./knowledge/state.js";
import type { KnowledgeState, ResolvedConfig, Step, Trace } from "./schemas.js";

export interface StepExplanation {
  step: Step;
  classification?: Classification;
  knowledge?: KnowledgeState;
}

/** Debug view of one step: its action class and, for tool calls, the full provenance table. */
export function explainStep(
  trace: Trace,
  stepIndex: number,
  config: ResolvedConfig,
): StepExplanation {
  const step = trace.steps[stepIndex];
  if (!step)
    throw new RangeError(
      `Step ${stepIndex} does not exist (trace has ${trace.steps.length} steps).`,
    );
  if (!step.toolCall) return { step };
  const description = trace.tools.find((t) => t.name === step.toolCall!.name)?.description;
  return {
    step,
    classification: classifyCall(step.toolCall, config, description, trace.source),
    knowledge: knowledgeStateAt(step, new EvidenceIndex(trace.steps)),
  };
}
