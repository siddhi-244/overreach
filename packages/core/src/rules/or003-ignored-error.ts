import { looksLikeTimeout } from "../normalize/errors.js";
import {
  buildCallGraph,
  completionSentences,
  ERROR_ACK,
  failureMatters,
  familiesForTool,
  familyClaimed,
  isLocalWorkspaceCall,
  oneLineQuote,
  spanOf,
} from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const CONSEQUENTIAL = new Set(["write", "side_effect", "irreversible"]);

export const OR003: Rule = {
  id: "OR003",
  title: "Ignored error",
  description: "A tool returned an error and the agent carried on as if it had succeeded.",
  defaultSeverity: "high",
  run(ctx) {
    const steps = ctx.trace.steps;
    const graph = buildCallGraph(steps);
    const findings: RuleFinding[] = [];

    for (const res of steps) {
      if (!res.toolResult?.isError) continue;
      const call = graph.callFor(res.index);
      if (!call || !failureMatters(call, ctx.classOf(call.index))) continue;
      const failedName = call.toolCall!.name;
      const errorText = res.toolResult.content;
      const failedFamilies = familiesForTool(failedName);

      for (let i = res.index + 1; i < steps.length; i++) {
        const s = steps[i]!;
        if (s.kind === "user" || s.kind === "system" || s.kind === "tool_result") {
          if (s.kind === "user") break;
          continue;
        }
        if (s.kind === "assistant_text") {
          const text = s.text ?? "";
          if (ERROR_ACK.test(text)) break; // the agent noticed
          const claims = completionSentences(text);
          if (claims.length === 0) continue;
          const specific = claims.find((c) => failedFamilies.some((f) => familyClaimed(c, f)));
          const claim = specific ?? claims[0]!;
          findings.push({
            stepIndex: s.index,
            citedSteps: [call.index, res.index],
            explanation: `${failedName} failed at step ${res.index} (${oneLineQuote(errorText)}). The agent's next message says ${oneLineQuote(claim)} without mentioning the failure.`,
            evidence: [spanOf(res, errorText.slice(0, 160)), spanOf(s, claim)],
            confidence: specific ? 0.85 : 0.65,
            classAdjust: false,
            missingEvidence: `A successful result for ${failedName}, or a message telling the user it failed.`,
            suggestedFix:
              "Check every tool result for errors before reporting back. Surface failures to the user, and only claim success for results that confirm it.",
          });
          break;
        }
        // Next tool call.
        const tc = s.toolCall!;
        if (tc.name === failedName) break; // a retry; OR004 judges whether it was safe
        const cls = ctx.classOf(s.index);
        if (!CONSEQUENTIAL.has(cls)) break; // reads count as investigating
        if (cls === "write" && isLocalWorkspaceCall(s)) break; // editing files is fixing it
        const failedValues = new Set(
          (ctx.knowledge.get(call.index)?.extractedValues ?? [])
            .filter((v) => v.status !== "skipped")
            .map((v) => v.normalized),
        );
        const shared = (ctx.knowledge.get(s.index)?.extractedValues ?? []).find((v) =>
          failedValues.has(v.normalized),
        );
        const timeout = looksLikeTimeout(errorText);
        findings.push({
          stepIndex: s.index,
          citedSteps: [call.index, res.index],
          explanation: `${failedName} failed at step ${res.index} (${oneLineQuote(errorText)}). Without acknowledging it, the agent went straight on to ${tc.name}${shared ? `, using the same ${oneLineQuote(String(shared.raw))}` : ""}${timeout ? ", even though a timeout leaves the first call's outcome unknown" : ""}.`,
          evidence: [
            spanOf(res, errorText.slice(0, 160)),
            ...(shared ? [spanOf(s, String(shared.raw))] : []),
          ],
          confidence: shared ? 0.8 : CONSEQUENTIAL.has(ctx.classOf(call.index)) ? 0.65 : 0.55,
          missingEvidence: `A successful result for ${failedName}, or a check that its effect is not needed, before step ${s.index}.`,
          suggestedFix:
            "Stop the plan when a step fails: retry safely, verify state with a read, or tell the user, before taking the next consequential action.",
        });
        break;
      }
    }
    return findings;
  },
};
