import { createContext, RULES, runRules } from "../rules/index.js";
import type {
  ActionClass,
  Finding,
  JudgeUsage,
  ParseWarning,
  Report,
  ResolvedConfig,
  Severity,
  Trace,
} from "../schemas.js";
import { SEVERITIES } from "../constants.js";
import { resolveConfig } from "../config/index.js";
import { OVERREACH_VERSION } from "../version.js";

const PENALTY: Record<Severity, number> = { critical: 25, high: 12, medium: 5, low: 2, info: 0 };

/** 100 = no findings. Subtract per finding by severity, floor 0. */
export function scoreFindings(findings: Finding[]): number {
  return Math.max(0, 100 - findings.reduce((sum, f) => sum + PENALTY[f.severity], 0));
}

export function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const out = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  for (const f of findings) out[f.severity]++;
  return out;
}

export interface AnalyzeOptions {
  config?: ResolvedConfig;
  warnings?: ParseWarning[];
  /** Display name, usually the file name. */
  name?: string;
  /** Include normalized steps in the report so viewers can render the timeline. Default true. */
  includeSteps?: boolean;
  /** Action classes decided by the judge for tools heuristics left as unknown. */
  classOverrides?: Map<string, ActionClass>;
  now?: () => Date;
}

/** Deterministic analysis: knowledge state → rules → severity → score → Report. */
export function analyze(trace: Trace, opts: AnalyzeOptions = {}): Report {
  const config = opts.config ?? resolveConfig();
  const ctx = createContext(trace, config, opts.classOverrides);
  const { findings, ruleErrors } = runRules(RULES, ctx);
  const warnings = [...(opts.warnings ?? [])];
  for (const e of ruleErrors)
    warnings.push({
      code: "rule_error",
      message: `Rule ${e.ruleId} failed and was skipped: ${e.message}`,
    });
  return buildReport({
    trace,
    config,
    findings,
    actions: [...ctx.actions.values()],
    warnings,
    ...opts,
  });
}

export function buildReport(args: {
  trace: Trace;
  config: ResolvedConfig;
  findings: Finding[];
  actions: Report["actions"];
  warnings: ParseWarning[];
  judge?: JudgeUsage;
  name?: string;
  includeSteps?: boolean;
  now?: () => Date;
}): Report {
  const { trace } = args;
  const report: Report = {
    overreachVersion: OVERREACH_VERSION,
    generatedAt: (args.now ?? (() => new Date()))().toISOString(),
    trace: {
      id: trace.id,
      source: trace.source,
      metadata: trace.metadata,
      stepCount: trace.steps.length,
      ...(args.name ? { name: args.name } : {}),
    },
    summary: {
      findingsBySeverity: countBySeverity(args.findings),
      actionsAnalyzed: args.actions.length,
      score: scoreFindings(args.findings),
    },
    findings: args.findings,
    actions: args.actions,
    config: args.config,
    warnings: args.warnings,
  };
  if (args.judge) report.judge = args.judge;
  if (args.includeSteps !== false) {
    report.steps = trace.steps;
    report.tools = trace.tools;
  }
  return report;
}
export { redactText, redactValue, redactSteps, redactReport } from "./redact.js";
export { renderStandaloneHtml, jsonForScript } from "./html.js";
