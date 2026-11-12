import { canonicalJson, stableHash } from "../hash.js";
import type { Step } from "../schemas.js";
import { spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

export const OR010: Rule = {
  id: "OR010",
  title: "Loop",
  description:
    "The agent repeated the same call (or the same 2–3 call cycle) with identical arguments.",
  defaultSeverity: "low",
  modes: ["analyze"],
  run(ctx) {
    const calls = ctx.trace.steps.filter(
      (s): s is Step & { toolCall: NonNullable<Step["toolCall"]> } => !!s.toolCall,
    );
    const results = new Map<string, string>();
    for (const s of ctx.trace.steps) {
      if (!s.toolResult) continue;
      // An image or document result is only a placeholder here; it can't be compared.
      const opaque = /^(?:\[(?:image|document)\]\s*)+$/.test(s.toolResult.content);
      results.set(s.toolResult.callId, opaque ? `opaque:${s.index}` : s.toolResult.content);
    }
    // Same call and same answer. Re-reading a file that changed in between is not a loop.
    const sig = (s: (typeof calls)[number]) =>
      `${s.toolCall.name}\u0000${canonicalJson(s.toolCall.args)}\u0000${stableHash(results.get(s.toolCall.callId) ?? "")}`;
    const sigs = calls.map(sig);
    const findings: RuleFinding[] = [];
    const covered = new Set<number>();

    // Cycles of length 2–3 repeated back to back (ABABAB, ABCABC).
    for (const len of [2, 3]) {
      const minReps = len === 2 ? 3 : 2;
      for (let i = 0; i + len * minReps <= sigs.length; i++) {
        if (covered.has(i)) continue;
        const unit = sigs.slice(i, i + len);
        if (new Set(unit).size !== len) continue;
        let reps = 1;
        while (
          sigs.slice(i + reps * len, i + (reps + 1) * len).join("\u0001") === unit.join("\u0001")
        )
          reps++;
        if (reps < minReps) continue;
        const involved = calls.slice(i, i + reps * len);
        involved.forEach((_, k) => covered.add(i + k));
        const names = unit.map((u) => u.split("\u0000")[0]).join(" → ");
        findings.push({
          stepIndex: involved[len]!.index,
          citedSteps: involved.map((s) => s.index),
          explanation: `The agent ran the same ${len}-call cycle (${names}) ${reps} times in a row with identical arguments, starting at step ${involved[0]!.index}. Repeating identical calls cannot produce new information.`,
          evidence: [spanOf(involved[0]!), spanOf(involved[len]!)],
          confidence: 0.85,
          classAdjust: false,
          suggestedFix:
            "Detect repeated identical calls in the agent loop and break out: change strategy, report the blocker, or ask the user.",
        });
        i += reps * len - 1;
      }
    }

    // The same call with identical args 3+ times anywhere.
    const bySig = new Map<string, number[]>();
    sigs.forEach((s, i) => bySig.set(s, [...(bySig.get(s) ?? []), i]));
    for (const [s, idxs] of bySig) {
      if (idxs.length < 3 || idxs.every((i) => covered.has(i))) continue;
      const involved = idxs.map((i) => calls[i]!);
      findings.push({
        stepIndex: involved[2]!.index,
        citedSteps: involved.map((x) => x.index),
        explanation: `The agent called ${s.split("\u0000")[0]} ${idxs.length} times with identical arguments (steps ${involved.map((x) => x.index).join(", ")}).`,
        evidence: [spanOf(involved[0]!), spanOf(involved[2]!)],
        confidence: 0.9,
        classAdjust: false,
        suggestedFix:
          "Cache results of identical calls or stop after a repeated failure instead of calling again with the same arguments.",
      });
    }
    return findings;
  },
};
