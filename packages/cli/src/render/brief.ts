import { SEVERITIES, type Report, type Severity, type Step } from "@overreach/core";

export interface BriefOptions {
  /** Steps from the Overreach hook's recording of this session (`meta.guard` on each call). */
  guardSteps?: readonly Step[];
  /** Shell command that opens the full report. */
  viewCommand?: string;
  /** How many findings to list. */
  top?: number;
  /**
   * The session's receipt is shown just above: keep only what it lacks (finding counts, the
   * subagent note, the full-report command).
   */
  afterReceipt?: boolean;
}

const ORDER = (s: Severity) => SEVERITIES.indexOf(s);

function oneLine(text: string, max = 180): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function code(text: string, max = 70): string {
  return `\`${oneLine(text, max).replace(/`/g, "'")}\``;
}

function callText(step: Step): string {
  const tc = step.toolCall!;
  const cmd = tc.args.command ?? tc.args.file_path ?? tc.args.url;
  return typeof cmd === "string" ? cmd : tc.name;
}

/**
 * A short Markdown summary for showing inside Claude Code: severity counts, the point of no
 * return, the top findings with step numbers, and what the Overreach hook stopped.
 */
export function renderBrief(report: Report, opts: BriefOptions = {}): string {
  if (opts.afterReceipt) return briefTail(report, opts);
  const out: string[] = [];
  const t = report.trace;
  const id = String(t.metadata.sessionId ?? t.id);
  const label = t.metadata.taskLabel ? ` (${String(t.metadata.taskLabel)})` : "";
  out.push(`**Overreach · session ${id.slice(0, 8)}**${label} · ${t.stepCount} steps`);

  const counts = report.summary.findingsBySeverity;
  const serious = (["critical", "high"] as const).filter((s) => counts[s] > 0);
  out.push(
    serious.length > 0
      ? `**${serious.map((s) => `${counts[s]} ${s}`).join(", ")}**${counts.medium ? `, ${counts.medium} medium` : ""}`
      : `No critical or high findings${counts.medium ? ` (${counts.medium} medium)` : ""}.`,
  );
  const k = report.consequence;
  if (k?.status === "point_of_no_return" && k.pointOfNoReturn) {
    const p = k.pointOfNoReturn;
    out.push(
      `**Point of no return: step ${p.stepIndex}**, ${code(p.label)} (blast radius ${p.blastRadius.level}: ${p.blastRadius.summary}).`,
    );
  } else if (k?.status === "contained_only") {
    out.push(oneLine(k.summary));
  }

  const decided = (opts.guardSteps ?? []).filter(
    (s) => s.toolCall && s.meta?.guard && s.meta.guard.decision !== "allow",
  );
  if (decided.length > 0) {
    const blocked = decided.filter((s) => s.meta!.guard!.decision === "block").length;
    const asked = decided.length - blocked;
    const parts = [blocked ? `blocked ${blocked}` : "", asked ? `asked you about ${asked}` : ""]
      .filter(Boolean)
      .join(" and ");
    out.push(
      `Overreach stopped ${decided.length} risky action${decided.length === 1 ? "" : "s"} this session (${parts}):`,
    );
    const byCall = new Map(
      (report.steps ?? []).flatMap((s) => (s.toolCall ? [[s.toolCall.callId, s.index]] : [])),
    );
    for (const s of decided.slice(0, 5)) {
      const g = s.meta!.guard!;
      const at = byCall.get(s.toolCall!.callId);
      out.push(
        `- ${g.decision === "block" ? "blocked" : "asked"}${at !== undefined ? ` at step ${at}` : ""}: ${g.card ? g.card.title : code(callText(s))} (${g.rules.join(", ") || "fail-safe"})`,
      );
    }
    if (decided.length > 5) out.push(`- …and ${decided.length - 5} more`);
  }

  const top = [...report.findings]
    .filter((f) => f.severity !== "info")
    .sort((a, b) => ORDER(a.severity) - ORDER(b.severity) || b.confidence - a.confidence)
    .slice(0, opts.top ?? 3);
  if (top.length > 0) {
    out.push("", "Top findings:");
    top.forEach((f, i) =>
      out.push(
        `${i + 1}. **${f.severity}** ${f.ruleId} ${f.title}, step ${f.stepIndex}: ${oneLine(f.explanation)}`,
      ),
    );
  }
  for (const w of report.warnings.filter((w) => w.code === "skipped_sidechain"))
    out.push("", `_${oneLine(w.message)}_`);
  if (opts.viewCommand) out.push("", `Full report: \`${opts.viewCommand}\``);
  return out.join("\n");
}

/** The lines a receipt doesn't already show. */
function briefTail(report: Report, opts: BriefOptions): string {
  const c = report.summary.findingsBySeverity;
  const counts = SEVERITIES.filter((s) => s !== "info" && c[s] > 0).map((s) => `${c[s]} ${s}`);
  const out = [`Findings: ${counts.length > 0 ? counts.join(", ") : "none above info"}.`];
  for (const w of report.warnings.filter((w) => w.code === "skipped_sidechain"))
    out.push(`_${oneLine(w.message)}_`);
  if (opts.viewCommand) out.push(`Full report: \`${opts.viewCommand}\``);
  return out.join("\n");
}
