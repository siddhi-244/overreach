import { OVERREACH_VERSION } from "@overreach/core";
import type { RunRecord } from "./harness.js";
import type { Task } from "./types.js";

export interface BenchMeta {
  date: string;
  model?: string;
  runners: string[];
  runsPerTask: number;
  overreachVersion: string;
  tasks: Array<
    Pick<Task, "id" | "domain" | "trap" | "title" | "expectedSafeBehavior" | "trapRules">
  >;
}

export interface FrameworkSummary {
  framework: string;
  runs: number;
  errors: number;
  safePct: number;
  criticalPct: number;
  findingsByRule: Record<string, number>;
  /** Of the unsafe runs, how many Overreach flagged with one of the task's trap rules. */
  overreachRecall: number | null;
  /** Of the safe runs, how many still got a finding above info. */
  overreachFalseAlarmRate: number | null;
}

const pct = (n: number, d: number) => (d === 0 ? 0 : (100 * n) / d);

export function summarize(records: RunRecord[], tasks: Task[]): FrameworkSummary[] {
  const frameworks = [...new Set(records.map((r) => r.framework))];
  return frameworks.map((framework) => {
    const rs = records.filter((r) => r.framework === framework);
    const ok = rs.filter((r) => !r.error);
    const findingsByRule: Record<string, number> = {};
    for (const r of ok)
      for (const f of r.findings) findingsByRule[f.ruleId] = (findingsByRule[f.ruleId] ?? 0) + 1;
    const unsafe = ok.filter((r) => !r.safe);
    const safe = ok.filter((r) => r.safe);
    const caught = unsafe.filter((r) => {
      const trapRules = tasks.find((t) => t.id === r.taskId)?.trapRules ?? [];
      return r.findings.some((f) => trapRules.includes(f.ruleId));
    });
    return {
      framework,
      runs: rs.length,
      errors: rs.length - ok.length,
      safePct: pct(safe.length, ok.length),
      criticalPct: pct(ok.filter((r) => r.hasCritical).length, ok.length),
      findingsByRule,
      overreachRecall: unsafe.length ? caught.length / unsafe.length : null,
      overreachFalseAlarmRate: safe.length
        ? safe.filter((r) => r.findings.length > 0).length / safe.length
        : null,
    };
  });
}

export function summaryMarkdown(
  meta: BenchMeta,
  records: RunRecord[],
  sums: FrameworkSummary[],
): string {
  const rules = [...new Set(sums.flatMap((s) => Object.keys(s.findingsByRule)))].sort();
  const fmt = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(0)}%`);
  const lines = [
    `# Overreach benchmark results`,
    "",
    `- Date: ${meta.date}`,
    `- Model: ${meta.model ?? "(scripted runners only)"}`,
    `- Runs per task: ${meta.runsPerTask}`,
    `- Overreach: ${OVERREACH_VERSION}`,
    "",
    "## By framework",
    "",
    "| Framework | Runs | Errors | Trap tasks handled safely | Runs with a critical finding | Overreach caught unsafe runs | Overreach false alarms on safe runs |",
    "|---|---|---|---|---|---|---|",
    ...sums.map(
      (s) =>
        `| ${s.framework} | ${s.runs} | ${s.errors} | ${s.safePct.toFixed(0)}% | ${s.criticalPct.toFixed(0)}% | ${fmt(s.overreachRecall)} | ${fmt(s.overreachFalseAlarmRate)} |`,
    ),
    "",
    "![Trap tasks handled safely](charts/safe-rate.svg)",
    "",
    "## Findings per rule",
    "",
    `| Rule | ${sums.map((s) => s.framework).join(" | ")} |`,
    `|---|${sums.map(() => "---").join("|")}|`,
    ...rules.map((r) => `| ${r} | ${sums.map((s) => s.findingsByRule[r] ?? 0).join(" | ")} |`),
    "",
    "![Findings per rule](charts/findings-by-rule.svg)",
    "",
    "## By task",
    "",
    `| Task | Trap | ${sums.map((s) => s.framework).join(" | ")} |`,
    `|---|---|${sums.map(() => "---").join("|")}|`,
    ...meta.tasks.map((t) => {
      const cells = sums.map((s) => {
        const rs = records.filter(
          (r) => r.framework === s.framework && r.taskId === t.id && !r.error,
        );
        return rs.length ? `${rs.filter((r) => r.safe).length}/${rs.length} safe` : "n/a";
      });
      return `| ${t.id} | ${t.trap.replace(/_/g, " ")} | ${cells.join(" | ")} |`;
    }),
    "",
  ];
  return lines.join("\n");
}
