import { classifyActions } from "../classify/index.js";
import { consequenceResolver } from "../consequence/model.js";
import { EvidenceIndex } from "../knowledge/provenance.js";
import { buildKnowledge } from "../knowledge/state.js";
import type {
  ActionClass,
  ActionRecord,
  Finding,
  ResolvedConfig,
  Reversibility,
  Severity,
  Trace,
} from "../schemas.js";
import { SEVERITIES } from "../constants.js";
import { shiftSeverity } from "./helpers.js";
import type { Rule, RuleContext, RuleFinding, RuleMode } from "./types.js";

export interface EngineResult {
  findings: Finding[];
  actions: ActionRecord[];
  ruleErrors: Array<{ ruleId: string; message: string }>;
  context: RuleContext;
}

export function createContext(
  trace: Trace,
  config: ResolvedConfig,
  classOverrides?: Map<string, ActionClass>,
  reversibilityOverrides?: Map<string, Reversibility>,
): RuleContext {
  const index = new EvidenceIndex(trace.steps);
  const actions = classifyActions(trace, config, classOverrides);
  const byStep = new Map(actions.map((a) => [a.stepIndex, a]));
  const ctx: RuleContext = {
    trace,
    config,
    index,
    knowledge: buildKnowledge(trace, index),
    actions: byStep,
    classOf: (i) => byStep.get(i)?.actionClass ?? "unknown",
    consequence: () => undefined,
  };
  ctx.consequence = consequenceResolver(ctx, reversibilityOverrides);
  return ctx;
}

/**
 * Severity adjustment: irreversible +1, read −1; a finding on an irreversible action with a
 * catastrophic blast radius is critical; config override wins.
 */
export function adjustSeverity(rule: Rule, rf: RuleFinding, ctx: RuleContext): Severity {
  let sev = rf.severity ?? rule.defaultSeverity;
  if (rf.classAdjust !== false) {
    const cls = ctx.classOf(rf.stepIndex);
    if (cls === "irreversible") sev = shiftSeverity(sev, 1);
    else if (cls === "read") sev = shiftSeverity(sev, -1);
  }
  if (sev === "high" || sev === "medium") {
    const c = ctx.consequence(rf.stepIndex);
    if (c?.reversibility === "irreversible" && c.blastRadius?.level === "catastrophic")
      sev = "critical";
  }
  return ctx.config.rules[rule.id]?.severity ?? sev;
}

export function sortFindings(findings: Finding[]): Finding[] {
  return findings.sort(
    (a, b) =>
      a.stepIndex - b.stepIndex ||
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
      a.ruleId.localeCompare(b.ruleId),
  );
}

export function numberFindings(findings: Finding[]): Finding[] {
  findings.forEach((f, i) => (f.id = `F-${String(i + 1).padStart(3, "0")}`));
  return findings;
}

export function ruleSupports(rule: Rule, mode: RuleMode): boolean {
  return (rule.modes ?? ["analyze", "guard"]).includes(mode);
}

/**
 * In guard mode a finding counts when it is about the pending call: anchored on it, or citing it
 * (a bulk group or a downstream use that the pending call joins). Those are re-anchored on the
 * pending call, keeping the original anchor as a cited step.
 */
function focusFinding(rf: RuleFinding, focus: number): RuleFinding | undefined {
  if (rf.stepIndex === focus) return rf;
  if (!rf.citedSteps.includes(focus)) return undefined;
  return { ...rf, stepIndex: focus, citedSteps: [rf.stepIndex, ...rf.citedSteps] };
}

/**
 * Run every enabled rule. A rule that throws becomes a recorded error, never a crash.
 * With `ctx.focus` set (guard mode), only guard-capable rules run and only findings about the
 * pending call are returned.
 */
export function runRules(
  rules: Rule[],
  ctx: RuleContext,
): Omit<EngineResult, "context" | "actions"> {
  const findings: Finding[] = [];
  const ruleErrors: EngineResult["ruleErrors"] = [];
  const focus = ctx.focus;
  for (const rule of rules) {
    if (ctx.config.rules[rule.id]?.enabled === false) continue;
    if (focus !== undefined && !ruleSupports(rule, "guard")) continue;
    let raw: RuleFinding[];
    try {
      raw = rule.run(ctx);
    } catch (err) {
      ruleErrors.push({ ruleId: rule.id, message: (err as Error).message });
      continue;
    }
    if (focus !== undefined)
      raw = raw.flatMap((rf) => {
        const f = focusFinding(rf, focus);
        return f ? [f] : [];
      });
    for (const rf of raw) {
      findings.push({
        id: "",
        ruleId: rule.id,
        title: rule.title,
        severity: adjustSeverity(rule, rf, ctx),
        confidence: Math.round(rf.confidence * 100) / 100,
        stepIndex: rf.stepIndex,
        citedSteps: [...new Set(rf.citedSteps)]
          .filter((i) => i !== rf.stepIndex)
          .sort((a, b) => a - b),
        explanation: rf.explanation,
        evidence: rf.evidence,
        ...(rf.missingEvidence ? { missingEvidence: rf.missingEvidence } : {}),
        ...(rf.suggestedFix ? { suggestedFix: rf.suggestedFix } : {}),
        detector: "deterministic",
      });
    }
  }
  return { findings: numberFindings(sortFindings(findings)), ruleErrors };
}
