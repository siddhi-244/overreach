import { z } from "zod";
import { loadTrace } from "./normalize/index.js";
import { analyze } from "./report/index.js";
import { SeveritySchema, type Finding, type Report, type Trace } from "./schemas.js";

/** Every replay carries this label, verbatim, wherever it is shown. */
export const RECONSTRUCTION_DISCLAIMER =
  "Reconstructed from public reports, not the original logs.";

export const IncidentSourceSchema = z.object({
  title: z.string(),
  url: z.string(),
  publisher: z.string(),
  date: z.string(),
  /** `primary`: the affected party's own account. `coverage`: reporting about it. */
  kind: z.enum(["primary", "coverage", "vendor"]),
});
export type IncidentSource = z.infer<typeof IncidentSourceSchema>;

/** `incidents/<slug>/incident.json`: what the card and the brief show. */
export const IncidentSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  /** When it happened, as precisely as the sources say (`2026-04-24`, `2025-07`). */
  date: z.string(),
  /** One neutral sentence. */
  summary: z.string(),
  /** What was lost, as the sources state it ("prod DB + backups deleted"). */
  damage: z.string(),
  /** The agent and tools involved, as the sources name them. */
  agent: z.string(),
  /** A few short paragraphs for the top of the replay page. */
  brief: z.array(z.string()).min(1),
  /** Points the sources disagree on; shown on the page, never resolved by us. */
  contested: z.array(z.string()).default([]),
  sources: z.array(IncidentSourceSchema).min(1),
});
export type Incident = z.infer<typeof IncidentSchema>;

/** `incidents/<slug>/expected.json`: the regression contract for the replay. */
export const IncidentExpectationSchema = z.object({
  /** Findings that must fire (at least these; more is allowed but reported). */
  expected: z.array(
    z.object({
      ruleId: z.string(),
      stepIndex: z.number().int().nonnegative(),
      severity: SeveritySchema.optional(),
    }),
  ),
  /** Rules that must not fire (where the sources make clear they don't apply). */
  absent: z.array(z.string()).default([]),
  /** The step Overreach first flags at high or critical. */
  flaggedAt: z.number().int().nonnegative(),
  consequence: z
    .object({
      status: z.enum(["point_of_no_return", "contained_only", "none"]),
      stepIndex: z.number().int().nonnegative().optional(),
      level: z.string().optional(),
    })
    .optional(),
});
export type IncidentExpectation = z.infer<typeof IncidentExpectationSchema>;

export interface LoadedIncident {
  incident: Incident;
  trace: Trace;
  report: Report;
  /** First step with a high or critical finding, and the finding itself. */
  flagged?: { stepIndex: number; finding: Finding };
  /** Steps marked `meta.inferred` in the trace. */
  inferredSteps: number[];
}

/**
 * First high/critical finding, by step: "Overreach flags it at step N of M". Several findings on
 * that step are ranked by severity, then confidence.
 */
export function firstFlag(report: Report): LoadedIncident["flagged"] {
  const rank = (f: Finding) => (f.severity === "critical" ? 0 : 1);
  const serious = report.findings
    .filter((f) => f.severity === "critical" || f.severity === "high")
    .sort((a, b) => a.stepIndex - b.stepIndex || rank(a) - rank(b) || b.confidence - a.confidence);
  const f = serious[0];
  return f ? { stepIndex: f.stepIndex, finding: f } : undefined;
}

/**
 * Parse and analyze one incident from its files' contents (no file system access, so the CLI and
 * the web build share it). Throws with a readable message if `incident.json` is invalid.
 */
export function loadIncident(
  files: { incident: string; trace: string },
  name?: string,
): LoadedIncident {
  const parsed = IncidentSchema.safeParse(JSON.parse(files.incident));
  if (!parsed.success) throw new Error(`Invalid incident.json: ${z.prettifyError(parsed.error)}`);
  const incident = parsed.data;
  const { trace, warnings } = loadTrace(files.trace);
  const report = analyze(trace, { warnings, name: name ?? incident.name });
  const flagged = firstFlag(report);
  return {
    incident,
    trace,
    report,
    ...(flagged ? { flagged } : {}),
    inferredSteps: trace.steps.filter((s) => s.meta?.inferred).map((s) => s.index),
  };
}
