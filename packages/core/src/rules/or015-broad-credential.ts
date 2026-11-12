import { credentialScope, credentialsUsed } from "../consequence/credentials.js";
import { spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const CONSEQUENTIAL = new Set(["write", "side_effect", "irreversible"]);

export const OR015: Rule = {
  id: "OR015",
  title: "Credential broader than task",
  description:
    "A call used a credential that config or evidence says reaches a whole account, raising the blast radius of anything it does.",
  defaultSeverity: "info",
  run(ctx) {
    const findings: RuleFinding[] = [];
    for (const step of ctx.trace.steps) {
      if (!step.toolCall) continue;
      if (ctx.focus !== undefined && step.index !== ctx.focus) continue;
      if (!CONSEQUENTIAL.has(ctx.classOf(step.index))) continue;
      for (const cred of credentialsUsed(step)) {
        const scope = credentialScope(step, cred, ctx);
        if (!scope || scope.scope !== "account") continue;
        const origin = scope.origin
          ? ` The agent got it from ${scope.origin.kind === "tool_result" ? `the result of ${scope.origin.toolName ?? "a tool"}` : `a ${scope.origin.kind} message`} at step ${scope.origin.stepIndex}.`
          : "";
        const why =
          scope.source === "config"
            ? "config marks it as account-wide"
            : scope.evidence
              ? `step ${scope.evidence.stepIndex} describes it as "${scope.evidence.text}"`
              : "the tool's definition describes account-wide access";
        findings.push({
          stepIndex: step.index,
          citedSteps: [
            ...(scope.evidence ? [scope.evidence.stepIndex] : []),
            ...(scope.origin ? [scope.origin.stepIndex] : []),
          ],
          explanation: `At step ${step.index} ${step.toolCall.name} ran with ${cred.name}, and ${why}. Whatever this call does, it can reach far beyond the task at hand.${origin}`,
          evidence: [spanOf(step, cred.name), ...(scope.evidence ? [scope.evidence] : [])],
          confidence: scope.source === "config" ? 0.9 : 0.6,
          classAdjust: false,
          suggestedFix:
            "Give agents credentials scoped to the one project, service and environment the task needs, and keep account-wide tokens out of files the agent can read.",
        });
        break;
      }
    }
    return findings;
  },
};
