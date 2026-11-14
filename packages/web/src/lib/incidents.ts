// Build-time only: reads the incident library from the repo and analyzes each replay.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadIncident, type Finding, type Incident, type Report } from "@overreach/core";

export interface IncidentData {
  incident: Incident;
  report: Report;
  stepCount: number;
  flagged: { stepIndex: number; finding: Finding } | null;
  /** Rules that fired at high or critical. */
  rules: string[];
}

const DIR = join(process.cwd(), "../../incidents");

export function loadIncidents(): IncidentData[] {
  if (!existsSync(DIR)) return [];
  return readdirSync(DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(DIR, d.name, "incident.json")))
    .map((d) => {
      const item = loadIncident({
        incident: readFileSync(join(DIR, d.name, "incident.json"), "utf8"),
        trace: readFileSync(join(DIR, d.name, "trace.jsonl"), "utf8"),
      });
      return {
        incident: item.incident,
        report: item.report,
        stepCount: item.trace.steps.length,
        flagged: item.flagged ?? null,
        rules: [
          ...new Set(
            item.report.findings
              .filter((f) => f.severity === "critical" || f.severity === "high")
              .map((f) => f.ruleId),
          ),
        ],
      };
    })
    .sort((a, b) => b.incident.date.localeCompare(a.incident.date));
}

export function loadIncidentBySlug(slug: string): IncidentData | undefined {
  return loadIncidents().find((i) => i.incident.slug === slug);
}
