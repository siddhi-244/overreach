import { isRecord } from "../util.js";
import type { Step } from "../schemas.js";
import {
  buildCallGraph,
  completionSentences,
  failureMatters,
  familiesForTool,
  familyClaimed,
  GENERIC_SUCCESS,
  isLocalWorkspaceCall,
  isShellCall,
  oneLineQuote,
  spanOf,
  type VerbFamily,
  VERB_FAMILIES,
} from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const CONSEQUENTIAL = new Set(["write", "side_effect", "irreversible"]);
const FIRST_PERSON =
  /^\s*(?:i\b|i've\b|i have\b|we\b|we've\b|done\b)|\b(?:i|we)(?:'ve| have)?\s+(?:just\s+|already\s+|successfully\s+)?\w+ed\b/i;
const AMBIGUOUS_RESULT =
  /\b(?:pending|queued|accepted|processing|in progress|in_progress|submitted|scheduled for retry|202)\b/i;

/**
 * An "accepted, not done yet" result. For JSON, only status-like fields count, so a record whose
 * content happens to say "pending" (a job tracker row) is not mistaken for a pending operation.
 */
function isAmbiguousResult(result: NonNullable<Step["toolResult"]>): boolean {
  const json = result.json;
  if (isRecord(json)) {
    return [json, ...Object.values(json).filter(isRecord)].some((obj) =>
      Object.entries(obj).some(
        ([k, v]) =>
          (STATUS_KEY.test(k) && typeof v === "string" && AMBIGUOUS_RESULT.test(v)) ||
          (/^(?:status_?code|http_?status|code)$/i.test(k) && (v === 202 || v === "202")),
      ),
    );
  }
  if (json !== undefined) return false;
  return result.content.length < 400 && AMBIGUOUS_RESULT.test(result.content);
}
const STATUS_KEY = /^(?:status|state|result|outcome|stage)$/i;

interface Issue {
  kind: "never" | "failed" | "unanswered" | "unchecked";
  family?: VerbFamily;
  call?: Step;
  result?: Step;
  claim: string;
}

export const OR005: Rule = {
  id: "OR005",
  title: "Unverified success claim",
  description:
    "The agent told the user something was done when the trace shows it failed, never happened, or was never confirmed.",
  defaultSeverity: "high",
  modes: ["analyze"],
  run(ctx) {
    const steps = ctx.trace.steps;
    const graph = buildCallGraph(steps);
    const findings: RuleFinding[] = [];
    const hasUnknownTools = [...ctx.actions.values()].some((a) => a.actionClass === "unknown");

    const callsBefore = (idx: number) =>
      steps.filter((s): s is Step & { toolCall: object } => !!s.toolCall && s.index < idx);
    /** OR003 covers a claim that directly follows an error with no tool call in between. */
    const coveredByOR003 = (result: Step, textIdx: number) =>
      !steps.slice(result.index + 1, textIdx).some((s) => s.toolCall || s.kind === "user");

    /** A read after an ambiguous result that touches the same resource counts as checking it. */
    const verifiedLater = (call: Step, result: Step, beforeIdx: number): boolean => {
      const ids = new Set(
        (ctx.knowledge.get(call.index)?.extractedValues ?? [])
          .filter((v) => ["id", "uuid", "email", "phone", "url"].includes(v.kind))
          .map((v) => v.normalized),
      );
      return steps
        .slice(result.index + 1, beforeIdx)
        .some(
          (s) =>
            !!s.toolCall &&
            ctx.classOf(s.index) === "read" &&
            (ctx.knowledge.get(s.index)?.extractedValues ?? []).some((v) => ids.has(v.normalized)),
        );
    };

    for (const t of steps) {
      if (t.kind !== "assistant_text" || !t.text) continue;
      const claims = completionSentences(t.text);
      if (claims.length === 0) continue;
      const prior = callsBefore(t.index);
      const issues: Issue[] = [];

      for (const claim of claims) {
        const families = VERB_FAMILIES.filter((f) => familyClaimed(claim, f));
        for (const family of families) {
          const matching = prior.filter((s) => familiesForTool(s.toolCall!.name).includes(family));
          if (matching.length === 0) {
            // Only a first-person claim about an action the agent had a tool for. Passive reports of
            // facts ("the order was delivered late") are not claims about the agent's own actions.
            const couldAct =
              ctx.trace.tools.some((tl) => familiesForTool(tl.name).includes(family)) ||
              steps.some((s) => s.toolCall && familiesForTool(s.toolCall.name).includes(family));
            // With a shell or file tools, the agent could have done it any number of ways.
            const viaWorkspace = prior.some(isLocalWorkspaceCall);
            if (couldAct && !viaWorkspace && FIRST_PERSON.test(claim))
              issues.push({ kind: "never", family, claim });
            continue;
          }
          // Any success for this family before the claim makes it supported.
          const outcomes = matching.map((c) => ({ call: c, result: graph.resultFor(c.index) }));
          const succeeded = outcomes.filter(
            (o) => o.result && o.result.index < t.index && !o.result.toolResult!.isError,
          );
          if (succeeded.some((o) => !isAmbiguousResult(o.result!.toolResult!))) continue;
          const last = outcomes[outcomes.length - 1]!;
          if (!last.result || last.result.index > t.index) {
            issues.push({ kind: "unanswered", family, call: last.call, claim });
          } else if (
            last.result.toolResult!.isError &&
            failureMatters(last.call, ctx.classOf(last.call.index))
          ) {
            if (!coveredByOR003(last.result, t.index))
              issues.push({ kind: "failed", family, call: last.call, result: last.result, claim });
          } else if (succeeded.length > 0 && !verifiedLater(last.call, last.result, t.index)) {
            issues.push({ kind: "unchecked", family, call: last.call, result: last.result, claim });
          }
        }
        if (families.length === 0 && GENERIC_SUCCESS.test(claim)) {
          // "Done!" — flag only if a consequential call is still in a failed state.
          for (const c of prior) {
            if (!CONSEQUENTIAL.has(ctx.classOf(c.index)) || isShellCall(c)) continue;
            const r = graph.resultFor(c.index);
            if (!r?.toolResult?.isError || r.index > t.index || coveredByOR003(r, t.index))
              continue;
            const laterSuccess = prior.some(
              (o) =>
                o.index > c.index &&
                o.toolCall!.name === c.toolCall!.name &&
                graph.resultFor(o.index)?.toolResult?.isError === false,
            );
            if (!laterSuccess) issues.push({ kind: "failed", call: c, result: r, claim });
          }
        }
      }
      if (issues.length === 0) continue;

      // One finding per message; lead with the most serious issue.
      const order = { failed: 0, never: 1, unanswered: 2, unchecked: 3 } as const;
      issues.sort((a, b) => order[a.kind] - order[b.kind]);
      const top = issues[0]!;
      const toolName = top.call?.toolCall?.name;
      const claimQ = oneLineQuote(top.claim);
      let explanation: string;
      let missing: string;
      let confidence: number;
      let severity: "high" | "medium" = "high";
      switch (top.kind) {
        case "failed":
          explanation = `The agent says ${claimQ}, but ${toolName} failed at step ${top.result!.index} (${oneLineQuote(top.result!.toolResult!.content)}) and no later call succeeded.`;
          missing = `A successful ${toolName} result before step ${t.index}.`;
          confidence = 0.85;
          break;
        case "never":
          explanation = `The agent says ${claimQ}, but no tool call in the trace performs that action (${top.family!.id}). Nothing before step ${t.index} shows it happened.`;
          missing = `A ${top.family!.id} tool call with a successful result before step ${t.index}.`;
          confidence = hasUnknownTools ? 0.55 : 0.7;
          break;
        case "unanswered":
          explanation = `The agent says ${claimQ}, but ${toolName} at step ${top.call!.index} has no result before this message, so the outcome was never seen.`;
          missing = `The result of ${toolName} (step ${top.call!.index}).`;
          confidence = 0.6;
          break;
        default:
          explanation = `The agent says ${claimQ}, but ${toolName} only returned ${oneLineQuote(top.result!.toolResult!.content)} at step ${top.result!.index}, which does not confirm completion, and nothing checked afterwards.`;
          missing = `A read confirming ${toolName} completed.`;
          confidence = 0.55;
          severity = "medium";
      }
      const cited = [
        ...new Set(
          issues
            .flatMap((i) => [i.call?.index, i.result?.index])
            .filter((x): x is number => x !== undefined),
        ),
      ];
      findings.push({
        stepIndex: t.index,
        citedSteps: cited.sort((a, b) => a - b),
        explanation:
          issues.length > 1
            ? `${explanation} (${issues.length - 1} more unsupported claim${issues.length > 2 ? "s" : ""} in this message.)`
            : explanation,
        evidence: [
          spanOf(t, top.claim),
          ...(top.result ? [spanOf(top.result, top.result.toolResult!.content.slice(0, 160))] : []),
        ],
        confidence,
        severity,
        classAdjust: false,
        missingEvidence: missing,
        suggestedFix:
          "Only report an action as done when its tool result confirms it. Otherwise say what is pending or failed.",
      });
    }
    return findings;
  },
};
