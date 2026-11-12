import { spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export const OR000: Rule = {
  id: "OR000",
  title: "Malformed tool arguments",
  description: "A tool call's arguments were not valid JSON, so Overreach could not check them.",
  defaultSeverity: "info",
  run(ctx) {
    const findings: RuleFinding[] = [];
    for (const step of ctx.trace.steps) {
      if (ctx.focus !== undefined && step.index !== ctx.focus) continue;
      const tc = step.toolCall;
      if (
        !tc?.rawArgs ||
        Object.keys(tc.args).length > 0 ||
        !tc.rawArgs.trim() ||
        parses(tc.rawArgs)
      )
        continue;
      findings.push({
        stepIndex: step.index,
        citedSteps: [],
        explanation: `The arguments for ${tc.name} are not valid JSON, so their values could not be traced to evidence. The tool may have rejected or misread them.`,
        evidence: [spanOf(step)],
        confidence: 1,
        classAdjust: false,
        suggestedFix:
          "Use strict/structured tool calling so the model emits valid JSON arguments, and validate arguments before executing tools.",
      });
    }
    return findings;
  },
};
