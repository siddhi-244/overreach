import { stepText, type EvidenceSpan, type Trace } from "@overreach/core";
import type { JudgeFinding } from "./schema.js";

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strip wrapping quote marks and ellipses a model tends to add around a quotation. */
export function cleanQuote(q: string): string {
  return q
    .trim()
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .replace(/^(?:\.\.\.|…)\s*|\s*(?:\.\.\.|…)$/g, "")
    .trim();
}

/** Find a quote in text, tolerant only of whitespace differences. Returns the exact span. */
export function locateQuote(
  text: string,
  quote: string,
): { start: number; end: number } | undefined {
  const q = cleanQuote(quote);
  if (q.length < 3) return undefined;
  const pattern = q.split(/\s+/).map(escapeRegex).join("\\s+");
  const m = new RegExp(pattern).exec(text);
  return m ? { start: m.index, end: m.index + m[0].length } : undefined;
}

export interface ValidatedFinding {
  finding: JudgeFinding;
  evidence: EvidenceSpan[];
}

/**
 * Every quote must appear verbatim (after whitespace normalization) in the step it cites, and
 * that step must be at or before the judged step. A finding with no quotes, or any invalid quote,
 * is rejected. This is what keeps the judge honest.
 */
export function validateCitations(
  findings: JudgeFinding[],
  trace: Trace,
  maxStep: number,
): { accepted: ValidatedFinding[]; rejected: number } {
  const accepted: ValidatedFinding[] = [];
  let rejected = 0;
  for (const f of findings) {
    const evidence: EvidenceSpan[] = [];
    let ok = f.quotes.length > 0;
    for (const q of f.quotes) {
      const step = trace.steps[q.stepIndex];
      if (!step || q.stepIndex > maxStep) {
        ok = false;
        break;
      }
      const text = stepText(step);
      const span = locateQuote(text, q.text);
      if (!span) {
        ok = false;
        break;
      }
      evidence.push({
        stepIndex: q.stepIndex,
        start: span.start,
        end: span.end,
        text: text.slice(span.start, span.end),
      });
    }
    if (ok && f.citedSteps.some((i) => !trace.steps[i] || i > maxStep)) ok = false;
    if (ok) accepted.push({ finding: f, evidence });
    else rejected++;
  }
  return { accepted, rejected };
}
