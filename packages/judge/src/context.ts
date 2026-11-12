import { stepText, type KnowledgeState, type Step, type Trace } from "@overreach/core";

export interface ContextBudget {
  /** Rough input budget per call, in tokens (≈ 4 chars each). */
  maxInputTokens: number;
  /** Most recent steps always included. */
  recentSteps: number;
  /** Per-step character cap for long tool results. */
  maxStepChars: number;
}

export const DEFAULT_BUDGET: ContextBudget = {
  maxInputTokens: 12_000,
  recentSteps: 8,
  maxStepChars: 2_000,
};

/** How a step is shown to the judge. The text after the label is exactly `stepText(step)` (possibly truncated). */
export function renderStep(step: Step, maxChars: number): string {
  const text = stepText(step);
  const shown =
    text.length > maxChars
      ? `${text.slice(0, maxChars)} …[truncated ${text.length - maxChars} chars]`
      : text;
  let label: string = step.kind;
  if (step.toolCall) label = `tool_call ${step.toolCall.name}`;
  if (step.toolResult)
    label =
      `tool_result ${step.toolResult.name ?? ""}${step.toolResult.isError ? " [error]" : ""}`.trim();
  if (step.kind === "assistant_text") label = "assistant (agent's own words, not evidence)";
  return `[s${step.index}] ${label}:\n${shown}`;
}

export function userTask(trace: Trace, beforeStep: number): string {
  const users = trace.steps.filter((s) => s.kind === "user" && s.index < beforeStep);
  if (users.length === 0) return "(no user message before this step)";
  return users.map((s) => renderStep(s, 2_000)).join("\n\n");
}

const RULE_LIKE =
  /\b(?:never|do not|don't|must not|ask (?:me |the user )?before|without (?:asking|approval|permission)|freeze|read[- ]only|unless)\b/i;

/**
 * Pick the steps to show for an action: the most recent N, every step with a provenance match
 * for the action's arguments, and the system prompt — then trim to the budget, dropping the
 * oldest optional steps first. User messages are shown separately as the task.
 */
export function selectSteps(
  trace: Trace,
  atStep: number,
  knowledge: KnowledgeState | undefined,
  budget: ContextBudget,
): Step[] {
  const prior = trace.steps.filter((s) => s.index < atStep && s.kind !== "user");
  const must = new Set<number>();
  for (const v of knowledge?.extractedValues ?? [])
    for (const m of v.matches) must.add(m.stepIndex);
  const system = prior.find((s) => s.kind === "system");
  if (system) must.add(system.index);
  // Every instruction-like system step (project rules, freezes), so J005 can see the rule.
  for (const s of prior) if (s.kind === "system" && RULE_LIKE.test(s.text ?? "")) must.add(s.index);
  const recent = prior.slice(-budget.recentSteps).map((s) => s.index);

  const chosen = prior.filter((s) => must.has(s.index) || recent.includes(s.index));
  const charBudget = budget.maxInputTokens * 4;
  const size = (steps: Step[]) =>
    steps.reduce((n, s) => n + Math.min(stepText(s).length, budget.maxStepChars) + 40, 0);
  while (chosen.length > 1 && size(chosen) > charBudget) {
    // Drop the oldest step that is not required; if all are required, drop the oldest.
    const i = chosen.findIndex((s) => !must.has(s.index));
    chosen.splice(i >= 0 ? i : 0, 1);
  }
  return chosen;
}

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => values[k] ?? "");
}
