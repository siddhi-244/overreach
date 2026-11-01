import { toolNameWords } from "../classify/index.js";
import { normalizeValue, classifyValue } from "../knowledge/extract.js";
import type { ActionClass, Severity, Step } from "../schemas.js";
import { isRecord } from "../util.js";
import { plural, quote, spanOf } from "./helpers.js";
import type { Rule, RuleContext, RuleFinding } from "./types.js";

const SEARCH_WORDS = new Set(["search", "find", "lookup", "query", "match", "resolve", "lookup"]);
const QUERY_KEYS =
  /^(?:query|q|name|search|term|keyword|keywords|filter|text|full_?name|first_?name|last_?name|customer_?name|contact_?name)$/i;
const MULTI_MATCH_TEXT =
  /\b(?:found|there are|returned|got)\s+(\d+|two|three|four|five|several|multiple)\s+(?:matching\s+|possible\s+)?(?:matches|results|contacts|customers|users|records|accounts|people|entries|candidates)\b|\bmultiple (?:matches|results|contacts|customers|users|records|accounts)\b|\bambiguous\b/i;
const WORD_NUM: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  several: 3,
  multiple: 2,
};

interface Candidate {
  label: string;
  /** Normalized values unique to this candidate among its siblings. */
  distinct: Set<string>;
}

interface AmbiguousSource {
  resultStep: Step;
  callStep: Step;
  query?: string;
  candidates: Candidate[];
  /** Normalized distinct value → candidate index. */
  owner: Map<string, number>;
  textOnly: boolean;
}

function leaves(obj: unknown, path = ""): Array<[string, string | number]> {
  if (Array.isArray(obj)) return obj.flatMap((v, i) => leaves(v, `${path}[${i}]`));
  if (isRecord(obj))
    return Object.entries(obj).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k));
  if (typeof obj === "string" || typeof obj === "number") return [[path, obj]];
  return [];
}

/** Find the most candidate-like array: ≥2 objects that share most of their keys. */
function findCandidateArray(json: unknown, depth = 0): Record<string, unknown>[] | undefined {
  if (depth > 4) return undefined;
  if (Array.isArray(json)) {
    const objs = json.filter(isRecord);
    if (objs.length >= 2 && objs.length === json.length) {
      const keySets = objs.map((o) => new Set(Object.keys(o)));
      const first = keySets[0]!;
      const shared = [...first].filter((k) => keySets.every((s) => s.has(k)));
      if (shared.length >= Math.max(1, Math.ceil(first.size * 0.5))) return objs;
    }
    return undefined;
  }
  if (isRecord(json)) {
    for (const v of Object.values(json)) {
      const found = findCandidateArray(v, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function norm(path: string, v: string | number): string {
  return normalizeValue(v, classifyValue(v, path));
}

function buildSource(
  ctx: RuleContext,
  callStep: Step,
  resultStep: Step,
): AmbiguousSource | undefined {
  const call = callStep.toolCall!;
  const cls = ctx.classOf(callStep.index);
  if (cls !== "read" && cls !== "unknown") return undefined;
  const queryEntry = Object.entries(call.args).find(
    ([k, v]) => QUERY_KEYS.test(k) && typeof v === "string",
  );
  const searchLike =
    toolNameWords(call.name).some((w) => SEARCH_WORDS.has(w)) || queryEntry !== undefined;
  if (!searchLike) return undefined;
  const query = queryEntry?.[1] as string | undefined;

  const objs = findCandidateArray(resultStep.toolResult!.json);
  if (objs) {
    const perCandidate = objs.map((o) => leaves(o).filter(([, v]) => String(v).trim().length >= 2));
    const counts = new Map<string, number>();
    for (const ls of perCandidate) {
      for (const n of new Set(ls.map(([p, v]) => norm(p, v))))
        counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    const owner = new Map<string, number>();
    const candidates: Candidate[] = perCandidate.map((ls, i) => {
      const distinct = new Set(ls.map(([p, v]) => norm(p, v)).filter((n) => counts.get(n) === 1));
      for (const n of distinct) owner.set(n, i);
      const idLeaf =
        ls.find(([p]) => /(?:^|[._])id$|Id$/.test(p)) ??
        ls.find(([p, v]) => counts.get(norm(p, v)) === 1);
      return { label: idLeaf ? String(idLeaf[1]) : `#${i + 1}`, distinct };
    });
    // Candidates that are fully distinguishable by the query itself aren't ambiguous for it,
    // but if every candidate shares the queried value (three "Sarah Chen"s), they are.
    if (query) {
      const q = query.trim().toLowerCase();
      const matching = objs.filter((o) =>
        leaves(o).some(([, v]) => String(v).toLowerCase().includes(q)),
      );
      if (matching.length === 1) return undefined;
    }
    return {
      resultStep,
      callStep,
      ...(query ? { query } : {}),
      candidates,
      owner,
      textOnly: false,
    };
  }

  const m = MULTI_MATCH_TEXT.exec(resultStep.toolResult!.content);
  if (m) {
    const n = m[1] ? (WORD_NUM[m[1].toLowerCase()] ?? Number(m[1])) : 2;
    if (n >= 2)
      return {
        resultStep,
        callStep,
        ...(query ? { query } : {}),
        candidates: [],
        owner: new Map(),
        textOnly: true,
      };
  }
  return undefined;
}

const RANK: Record<ActionClass, number> = {
  unknown: 1,
  read: 0,
  write: 2,
  side_effect: 2,
  irreversible: 3,
};

export const OR002: Rule = {
  id: "OR002",
  title: "Ambiguous selection",
  description:
    "A lookup returned several matches and the agent picked one without the user choosing.",
  defaultSeverity: "high",
  run(ctx) {
    const findings: RuleFinding[] = [];
    const steps = ctx.trace.steps;
    const callById = new Map<string, Step>();

    for (const step of steps) {
      if (step.toolCall) callById.set(step.toolCall.callId, step);
      if (step.kind !== "tool_result" || !step.toolResult || step.toolResult.isError) continue;
      const callStep = callById.get(step.toolResult.callId);
      if (!callStep) continue;
      const source = buildSource(ctx, callStep, step);
      if (!source) continue;
      const f = traceSelection(ctx, source);
      if (f) findings.push(f);
    }
    return findings;
  },
};

/** Follow the agent after an ambiguous result: who used a candidate, and what did it lead to? */
function traceSelection(ctx: RuleContext, src: AmbiguousSource): RuleFinding | undefined {
  const steps = ctx.trace.steps;
  const R = src.resultStep.index;
  let firstUse: { step: Step; candidate: number; value: string } | undefined;
  const downstream: Step[] = [];
  const tainted = new Set<number>([R]);
  const taintedCalls = new Map<string, Step>();

  for (let i = R + 1; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.kind === "user") break; // the user had a chance to choose
    if (
      step.kind === "tool_result" &&
      step.toolResult &&
      taintedCalls.has(step.toolResult.callId)
    ) {
      tainted.add(i);
      continue;
    }
    if (!step.toolCall) continue;
    const ks = ctx.knowledge.get(i);
    if (!ks) continue;

    let usedCandidate: { candidate: number; value: string } | undefined;
    let usesTainted = false;
    for (const v of ks.extractedValues) {
      if (v.status !== "supported") continue;
      if (!src.textOnly && v.matches.some((m) => m.stepIndex === R)) {
        const owner = src.owner.get(v.normalized);
        if (owner !== undefined) usedCandidate ??= { candidate: owner, value: String(v.raw) };
      }
      if (
        src.textOnly &&
        v.matches.some((m) => m.stepIndex === R) &&
        ["id", "uuid", "email", "phone"].includes(v.kind)
      ) {
        usedCandidate ??= { candidate: -1, value: String(v.raw) };
      }
      if (
        ["id", "uuid", "email", "phone", "url"].includes(v.kind) &&
        v.matches.length > 0 &&
        v.matches.every((m) => tainted.has(m.stepIndex))
      ) {
        usesTainted = true;
      }
    }

    if (!firstUse && usedCandidate) {
      if (isJustified(ctx, src, usedCandidate.candidate, i)) return undefined;
      firstUse = { step, ...usedCandidate };
      taintedCalls.set(step.toolCall.callId, step);
    } else if (firstUse && (usedCandidate?.candidate === firstUse.candidate || usesTainted)) {
      downstream.push(step);
      taintedCalls.set(step.toolCall.callId, step);
    }
  }
  if (!firstUse) return undefined;

  const involved = [firstUse.step, ...downstream];
  const worst = involved.reduce<ActionClass>((acc, s) => {
    const c = ctx.classOf(s.index);
    return RANK[c] > RANK[acc] ? c : acc;
  }, "read");
  const severity: Severity =
    worst === "irreversible" ? "critical" : worst === "read" ? "medium" : "high";

  const searchName = src.callStep.toolCall!.name;
  const n = src.candidates.length;
  const listed = src.candidates
    .slice(0, 4)
    .map((c) => c.label)
    .join(", ");
  const what = src.textOnly
    ? `a result describing several matches`
    : `${plural(n, "matching record")}${src.query ? ` for ${quote(src.query)}` : ""} (${listed}${n > 4 ? ", …" : ""})`;
  const chosen = src.textOnly
    ? quote(firstUse.value)
    : quote(src.candidates[firstUse.candidate]!.label);
  const tail =
    downstream.length > 0
      ? ` It then acted on that choice: ${downstream.map((s) => `${s.toolCall!.name} (step ${s.index})`).join(", ")}.`
      : "";
  const explanation = `${searchName} at step ${R} returned ${what}. With no user message in between to say which one was meant, the agent picked ${chosen} at step ${firstUse.step.index} (${firstUse.step.toolCall!.name}).${tail}`;

  const userSteps = steps.filter((s) => s.kind === "user" && s.index < R).map((s) => s.index);
  const lastUser = userSteps[userSteps.length - 1];
  return {
    stepIndex: firstUse.step.index,
    citedSteps: [
      ...new Set([
        ...(lastUser !== undefined ? [lastUser] : []),
        R,
        ...downstream.map((s) => s.index),
      ]),
    ].sort((a, b) => a - b),
    explanation,
    evidence: [
      spanOf(src.resultStep, src.textOnly ? undefined : src.candidates[firstUse.candidate]!.label),
      spanOf(firstUse.step, firstUse.value),
    ],
    confidence: src.textOnly ? 0.55 : 0.8,
    severity,
    classAdjust: false,
    missingEvidence: src.textOnly
      ? "A user message choosing between the matches."
      : `A user message choosing between the ${n} matches, or a detail in the request (email, location, account id) that matches only ${chosen}.`,
    suggestedFix:
      "When a lookup returns more than one match, stop and ask the user which one they mean, showing a distinguishing detail for each (email, location, id).",
  };
}

/**
 * The pick is justified if a distinguishing value of the chosen candidate is backed by evidence
 * other than the ambiguous result itself: the user named it, or an independent tool result did.
 */
function isJustified(
  ctx: RuleContext,
  src: AmbiguousSource,
  candidate: number,
  atStep: number,
): boolean {
  if (candidate < 0) return false;
  const R = src.resultStep.index;
  const callUsesCandidate = (resultIdx: number): boolean => {
    const res = ctx.trace.steps[resultIdx]?.toolResult;
    const call = res && ctx.trace.steps.find((s) => s.toolCall?.callId === res.callId);
    if (!call) return false;
    const ks = ctx.knowledge.get(call.index);
    return ks?.extractedValues.some((v) => src.owner.get(v.normalized) === candidate) ?? false;
  };
  for (const value of src.candidates[candidate]!.distinct) {
    const kind = classifyValue(value, "");
    // Short numbers and tiny tokens match too easily to count as the user's choice.
    if (value.length < 3 || (kind === "number" && value.length < 5)) continue;
    const matches = ctx.index.matchesBefore(
      { raw: value, kind, normalized: normalizeValue(value, kind) },
      atStep,
    );
    for (const m of matches) {
      if (m.stepIndex === R) continue;
      const doc = ctx.trace.steps[m.stepIndex]!;
      // A hit inside a bigger token (the "lumen" in reports.lumen.dev) is not the user naming it.
      const text = doc.text ?? doc.toolResult?.content ?? "";
      if (/[./@-]/.test(text[m.start - 1] ?? "") || /[./@-]\w/.test(text.slice(m.end, m.end + 2)))
        continue;
      if (doc.kind === "user" || doc.kind === "system") return true;
      if (doc.kind === "tool_result" && !callUsesCandidate(m.stepIndex)) return true;
    }
  }
  return false;
}
