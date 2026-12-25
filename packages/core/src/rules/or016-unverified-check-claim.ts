import type { Step } from "../schemas.js";
import { explainClaim, sessionChecks, verdicts, checkClaims } from "../verify/index.js";
import { isShellCall, spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const CONFIDENCE = { failed: 0.85, stale: 0.75, no_run: 0.7 } as const;

/**
 * The agent's messages that end a turn: text with no tool call after it before the user speaks
 * again (or the trace ends). That's where "all tests pass" is a report, not a plan.
 */
function turnEnds(steps: readonly Step[]): Step[] {
  const out: Step[] = [];
  let tail: Step[] = [];
  for (const s of steps) {
    if (s.kind === "assistant_text" && s.text) tail.push(s);
    else if (s.toolCall) tail = [];
    else if (s.kind === "user") {
      out.push(...tail);
      tail = [];
    }
  }
  return [...out, ...tail];
}

export const OR016: Rule = {
  id: "OR016",
  title: "Unverified check claim",
  description:
    "The agent said tests, the build, typecheck or lint pass, but no matching command passed after its last code edit.",
  defaultSeverity: "medium",
  modes: ["analyze"],
  run(ctx) {
    const steps = ctx.trace.steps;
    // Only coding sessions: the agent had a shell to run checks with.
    if (!steps.some(isShellCall)) return [];
    const cwd = typeof ctx.trace.metadata.cwd === "string" ? ctx.trace.metadata.cwd : undefined;
    const opts = { commands: ctx.config.verify.commands, ...(cwd ? { cwd } : {}) };
    const findings: RuleFinding[] = [];
    for (const t of turnEnds(steps)) {
      const claims = checkClaims(t.text!);
      if (claims.length === 0) continue;
      const before = steps.filter((s) => s.index < t.index);
      const bad = verdicts(claims, sessionChecks(before, opts)).filter(
        (c): c is typeof c & { verdict: keyof typeof CONFIDENCE } => c.verdict in CONFIDENCE,
      );
      if (bad.length === 0) continue;
      const top = [...bad].sort((a, b) => CONFIDENCE[b.verdict] - CONFIDENCE[a.verdict])[0]!;
      const text = explainClaim(top, { ...(cwd ? { cwd } : {}), steps: true })!;
      const cited = [
        ...new Set(
          bad
            .flatMap((c) => [c.check?.stepIndex, c.lastEdit?.stepIndex])
            .filter((i): i is number => i !== undefined),
        ),
      ].sort((a, b) => a - b);
      findings.push({
        stepIndex: t.index,
        citedSteps: cited,
        explanation:
          text.problem
            .replace(/^You said/, "The agent said")
            .replace(/\byour last edit\b/, "its last edit") +
          (bad.length > 1
            ? ` (${bad.length - 1} more unverified check claim${bad.length > 2 ? "s" : ""} in this message.)`
            : ""),
        evidence: [spanOf(t, top.sentence)],
        confidence: CONFIDENCE[top.verdict],
        severity: top.verdict === "failed" ? "high" : "medium",
        classAdjust: false,
        missingEvidence:
          top.verdict === "failed"
            ? `A passing ${top.family} run after step ${top.check!.stepIndex}.`
            : `A passing ${top.family} run after the last code edit${top.lastEdit ? ` (step ${top.lastEdit.stepIndex})` : ""}.`,
        suggestedFix:
          "Report a check as passing only when it ran after the last edit and passed. Otherwise say it wasn't run, or that it failed.",
      });
    }
    return findings;
  },
};
