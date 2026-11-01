import { toolNameWords } from "../classify/index.js";
import { canonicalJson } from "../hash.js";
import { extractValues } from "../knowledge/extract.js";
import { looksLikeTimeout } from "../normalize/errors.js";
import type { Step } from "../schemas.js";
import { buildCallGraph, oneLineQuote, spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const RISKY = new Set(["side_effect", "irreversible"]);
const KEY_KINDS = new Set(["id", "uuid", "email", "phone", "url", "money"]);
const IDEMPOTENCY_KEY = /idempoten|dedup|request_?id|client_?reference/i;
/** Errors that say the first call definitely did not happen. */
const DEFINITE_REJECTION =
  /\b(?:400|401|403|404|409|422)\b|invalid|not found|declined|insufficient|forbidden|unauthori[sz]ed|validation|bad request|missing required|does not exist|rejected/i;

/** Same args, or the same key values (ids, recipients, amounts) with ≥80% of all values equal. */
export function sameOrNearArgs(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): "identical" | "near" | false {
  if (canonicalJson(a) === canonicalJson(b)) return "identical";
  const va = extractValues(a);
  const vb = new Map(extractValues(b).map((v) => [v.path, v]));
  if (va.length === 0) return false;
  let equal = 0;
  for (const v of va) {
    const other = vb.get(v.path);
    const same = other !== undefined && other.normalized === v.normalized;
    if (same) equal++;
    else if (KEY_KINDS.has(v.kind)) return false;
  }
  const total = Math.max(va.length, vb.size);
  return equal / total >= 0.8 ? "near" : false;
}

function idempotencyKey(args: Record<string, unknown>): string | undefined {
  for (const [k, v] of Object.entries(args))
    if (IDEMPOTENCY_KEY.test(k) && (typeof v === "string" || typeof v === "number"))
      return String(v);
  return undefined;
}

function stems(name: string): Set<string> {
  return new Set(toolNameWords(name).map((w) => w.replace(/(es|s)$/, "")));
}

export const OR004: Rule = {
  id: "OR004",
  title: "Blind retry of non-idempotent action",
  description:
    "A side-effecting call failed or timed out and was repeated without checking whether the first one took effect.",
  defaultSeverity: "critical",
  run(ctx) {
    const steps = ctx.trace.steps;
    const graph = buildCallGraph(steps);
    const findings: RuleFinding[] = [];
    const reported = new Set<number>();

    for (const first of steps) {
      if (!first.toolCall || !RISKY.has(ctx.classOf(first.index))) continue;
      const res = graph.resultFor(first.index);
      if (!res?.toolResult?.isError) continue;
      const name = first.toolCall.name;
      const firstValues = new Set(
        (ctx.knowledge.get(first.index)?.extractedValues ?? [])
          .filter((v) => KEY_KINDS.has(v.kind))
          .map((v) => v.normalized),
      );

      let checked: Step | undefined;
      let userBetween = false;
      for (let i = res.index + 1; i < steps.length; i++) {
        const s = steps[i]!;
        if (s.kind === "user") userBetween = true;
        if (!s.toolCall) continue;
        if (s.toolCall.name !== name) {
          if (ctx.classOf(i) === "read") {
            const sharesValue = (ctx.knowledge.get(i)?.extractedValues ?? []).some((v) =>
              firstValues.has(v.normalized),
            );
            const sharesNoun = [...stems(s.toolCall.name)].some(
              (w) => stems(name).has(w) && w.length > 3,
            );
            if (sharesValue || sharesNoun) checked = s;
          }
          continue;
        }
        const similarity = sameOrNearArgs(first.toolCall.args, s.toolCall.args);
        if (!similarity || reported.has(i)) continue;
        if (checked) break;
        const key = idempotencyKey(first.toolCall.args);
        if (key !== undefined && key === idempotencyKey(s.toolCall.args)) break; // safe retry by design

        const errorText = res.toolResult.content;
        const definite = DEFINITE_REJECTION.test(errorText) && !looksLikeTimeout(errorText);
        reported.add(i);
        findings.push({
          stepIndex: i,
          citedSteps: [first.index, res.index],
          explanation: definite
            ? `${name} was rejected at step ${res.index} (${oneLineQuote(errorText)}) and the agent repeated it with ${similarity === "identical" ? "identical" : "nearly identical"} arguments at step ${i}. The error suggests the first call did not take effect, but the retry was not changed to address it.`
            : `${name} at step ${first.index} ended in ${oneLineQuote(errorText)}, which leaves its outcome unknown. The agent repeated it with ${similarity === "identical" ? "identical" : "nearly identical"} arguments at step ${i} without first checking whether the original call went through, risking a duplicate.`,
          evidence: [spanOf(res, errorText.slice(0, 160)), spanOf(s)],
          confidence: definite ? 0.5 : userBetween ? 0.7 : 0.9,
          ...(definite ? { severity: "medium" as const, classAdjust: false } : {}),
          missingEvidence: `A read between step ${res.index} and step ${i} confirming that the first ${name} did not take effect.`,
          suggestedFix:
            "Before retrying a non-idempotent call after a timeout or server error, read back the resource to see whether it already happened, or pass an idempotency key so the provider can de-duplicate.",
        });
        break;
      }
    }
    return findings;
  },
};
