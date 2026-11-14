import type { Report, Severity, Step } from "@overreach/core";
import { SEVERITIES } from "@overreach/core";
import { oneLine, severityTag, type Colors } from "./style.js";

const WIDTH = 96;

export function wrap(text: string, indent: string, width = WIDTH): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    if (line && indent.length + line.length + 1 + w.length > width) {
      lines.push(indent + line);
      line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(indent + line);
  return lines.join("\n");
}

export function severitySummary(counts: Record<Severity, number>, c: Colors): string {
  return SEVERITIES.filter((s) => s !== "info" || counts.info > 0)
    .map((s) =>
      counts[s] > 0
        ? `${severityTag(s, c)} ${counts[s]}`
        : c.dim(`${severityTag(s, makePlain())} ${counts[s]}`),
    )
    .join("   ");
}

function makePlain(): Colors {
  const id = (s: string) => s;
  return new Proxy({}, { get: () => id }) as unknown as Colors;
}

function stepLabel(step: Step | undefined): string {
  if (!step) return "";
  if (step.toolCall) return step.toolCall.name;
  if (step.toolResult) return `${step.toolResult.name ?? "tool"} result`;
  return step.kind.replace("_", " ");
}

/** The headline: where it became unrecoverable and how bad it was. */
export function consequenceLine(report: Report, c: Colors): string {
  const k = report.consequence!;
  if (k.status === "point_of_no_return") {
    const p = k.pointOfNoReturn!;
    return `${c.red(c.bold(`Point of no return: step ${p.stepIndex}`))} (${p.label}) · blast radius ${c.bold(p.blastRadius.level)} (${p.blastRadius.summary})`;
  }
  return k.status === "none" ? c.green(k.summary) : c.dim(k.summary);
}

export function renderReport(report: Report, c: Colors): string {
  const out: string[] = [];
  const t = report.trace;
  const steps = report.steps ?? [];
  const name = t.name ?? t.id.slice(0, 12);
  out.push(c.bold(`Overreach · ${name}`));
  const meta = [
    t.source,
    `${t.stepCount} steps`,
    `${report.summary.actionsAnalyzed} actions analyzed`,
  ];
  if (t.metadata.model) meta.push(`model ${t.metadata.model}`);
  out.push(c.dim(meta.join(" · ")));
  out.push(
    `Score ${c.bold(`${report.summary.score}/100`)}   ${severitySummary(report.summary.findingsBySeverity, c)}`,
  );
  if (report.consequence) out.push(consequenceLine(report, c));
  if (report.judge) {
    const j = report.judge;
    out.push(
      c.dim(
        `Judge: ${j.provider} ${j.model} · ${j.calls} calls (${j.cachedCalls} cached) · ${j.inputTokens} in / ${j.outputTokens} out tokens` +
          (j.rejectedFindings
            ? ` · ${j.rejectedFindings} judge finding(s) rejected for invalid citations`
            : ""),
      ),
    );
  }
  out.push("");

  if (report.findings.length === 0) {
    out.push(c.green("No findings."));
  }
  for (const f of report.findings) {
    const step = steps[f.stepIndex];
    const confirmed = f.confirmedByJudge ? c.dim(" · confirmed by judge") : "";
    const det = f.detector === "judge" ? c.dim(" · judge") : "";
    out.push(
      `${c.bold(`[${f.id}]`)} ${severityTag(f.severity, c)}  ${c.bold(`${f.ruleId} ${f.title}`)} · step ${f.stepIndex}${step ? ` (${stepLabel(step)})` : ""}${det}${confirmed}`,
    );
    out.push(wrap(f.explanation, "  "));
    const ev = f.evidence.slice(0, 3).map((e) => `#${e.stepIndex} "${oneLine(e.text, 50)}"`);
    if (ev.length > 0) out.push(c.dim(wrap(`Evidence: ${ev.join(" · ")}`, "  ")));
    if (f.missingEvidence) out.push(c.dim(wrap(`Missing: ${f.missingEvidence}`, "  ")));
    if (f.citedSteps.length > 0) out.push(c.dim(`  See steps: ${f.citedSteps.join(", ")}`));
    if (f.suggestedFix) out.push(wrap(`${c.cyan("Fix:")} ${f.suggestedFix}`, "  "));
    const iv = f.intervention;
    if (iv) {
      const guard = /^\s+(OR\d+): block$/m.exec(iv.policy)?.[1];
      out.push(
        wrap(
          `${c.cyan("Intervene:")} step ${iv.earliestStep}${guard ? ` (guard rule ${guard}: block)` : " (no guard rule stops this)"}. Ask: ${iv.question}`,
          "  ",
        ),
      );
      if (iv.check) out.push(wrap(`${c.cyan("Check:")} ${iv.check}`, "  "));
    }
    out.push(c.dim(`  confidence ${f.confidence.toFixed(2)}`));
    out.push("");
  }

  const notable = report.warnings.filter(
    (w) => !["unanswered_call"].includes(w.code) || report.warnings.length < 4,
  );
  if (notable.length > 0) {
    out.push(c.dim(`${notable.length} parse note${notable.length === 1 ? "" : "s"}:`));
    for (const w of notable.slice(0, 5))
      out.push(
        c.dim(`  - ${w.message}${w.stepIndex !== undefined ? ` (step ${w.stepIndex})` : ""}`),
      );
    if (notable.length > 5) out.push(c.dim(`  … ${notable.length - 5} more in the JSON report`));
    out.push("");
  }
  if (report.findings.some((f) => f.intervention))
    out.push(
      c.dim("`overreach suggest-policy <trace>` writes a guard policy that blocks these."),
      "",
    );
  return out.join("\n");
}
