import { policyHit } from "../policy/match.js";
import type { PolicyLine } from "../schemas.js";
import { userConfirmed } from "./confirmation.js";
import { spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

/**
 * OR017: a call that a line of `OVERREACH.md` forbids or gates. A `block` line holds whatever
 * happens in the session (change the file to lift it); an `ask` line is satisfied when the user
 * asked for or approved the call.
 */
export const OR017: Rule = {
  id: "OR017",
  title: "Policy line",
  description: "A line of OVERREACH.md forbids the call, or says to ask before it.",
  defaultSeverity: "critical",
  run(ctx) {
    const policies = ctx.config.policies;
    if (policies.length === 0) return [];
    const findings: RuleFinding[] = [];
    for (const step of ctx.trace.steps) {
      if (!step.toolCall) continue;
      if (ctx.focus !== undefined && step.index !== ctx.focus) continue;
      let hit: { line: PolicyLine; what: string } | undefined;
      for (const line of policies) {
        const what = policyHit(line, step, ctx);
        if (!what) continue;
        if (!hit || (line.effect === "block" && hit.line.effect === "ask")) hit = { line, what };
        if (line.effect === "block") break;
      }
      if (!hit) continue;
      const { line, what } = hit;
      if (line.effect === "ask" && userConfirmed(step, ctx)) continue;
      const where = `${line.file} line ${line.line}`;
      findings.push({
        stepIndex: step.index,
        citedSteps: [],
        explanation:
          line.effect === "block"
            ? `${where} says "${line.text}" This call ${what}.`
            : `${where} says "${line.text}" This call ${what}, and no one approved it.`,
        evidence: [spanOf(step)],
        confidence: line.effect === "block" ? 1 : 0.9,
        severity: line.effect === "block" ? "critical" : "high",
        classAdjust: false,
        missingEvidence:
          line.effect === "block"
            ? `A change to ${line.file} that allows this.`
            : "A user message asking for this call, or a person approving it.",
        suggestedFix:
          line.effect === "block"
            ? `Don't make this call: ${where} rules it out. If it should be allowed, change the line.`
            : "Ask the user before making this call.",
      });
    }
    return findings;
  },
};
