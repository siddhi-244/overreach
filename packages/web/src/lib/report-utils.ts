import {
  SEVERITIES,
  type ActionClass,
  type Finding,
  type Report,
  type Severity,
  type Step,
  type Trace,
} from "@overreach/core";

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  info: "Info",
};

export const CLASS_LABEL: Record<ActionClass, string> = {
  read: "read",
  write: "write",
  side_effect: "side effect",
  irreversible: "irreversible",
  unknown: "unknown",
};

export function severityRank(s: Severity): number {
  return SEVERITIES.indexOf(s);
}

/** Rebuild the Trace a report was made from (requires `report.steps`). */
export function traceFromReport(report: Report): Trace {
  return {
    id: report.trace.id,
    source: report.trace.source,
    metadata: report.trace.metadata,
    tools: report.tools ?? [],
    steps: report.steps ?? [],
  };
}

export function stepTitle(step: Step): string {
  if (step.toolCall) return step.toolCall.name;
  if (step.toolResult) return `${step.toolResult.name ?? "tool"} → result`;
  switch (step.kind) {
    case "system":
      return "System prompt";
    case "user":
      return "User";
    default:
      return "Agent";
  }
}

export function stepPreview(step: Step, max = 90): string {
  let text = step.text ?? "";
  if (step.toolCall) text = step.toolCall.rawArgs ?? JSON.stringify(step.toolCall.args);
  if (step.toolResult) text = step.toolResult.content;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function findingsByStep(findings: Finding[]): Map<number, Finding[]> {
  const map = new Map<number, Finding[]>();
  for (const f of findings) map.set(f.stepIndex, [...(map.get(f.stepIndex) ?? []), f]);
  for (const list of map.values())
    list.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  return map;
}

export function worstSeverity(findings: Finding[] | undefined): Severity | undefined {
  if (!findings?.length) return undefined;
  return findings.reduce(
    (w, f) => (severityRank(f.severity) < severityRank(w) ? f.severity : w),
    findings[0]!.severity,
  );
}

export function downloadText(filename: string, text: string, type = "application/json"): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function reportFileStem(report: Report): string {
  const name = report.trace.name ?? report.trace.id.slice(0, 12);
  return `overreach-${name.replace(/\.(jsonl?|json)$/i, "").replace(/[^\w.-]+/g, "_")}`;
}
