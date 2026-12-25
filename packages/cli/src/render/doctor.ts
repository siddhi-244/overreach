import type { CheckStatus, DoctorReport } from "../doctor.js";
import { tilde } from "../doctor.js";
import type { Colors } from "./style.js";

const GLYPH: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function renderDoctor(report: DoctorReport, c: Colors, home: string): string {
  const paint: Record<CheckStatus, (t: string) => string> = {
    ok: c.green,
    warn: c.yellow,
    fail: (t) => c.bold(c.red(t)),
    info: c.dim,
  };
  const lines = [
    c.bold(`Overreach doctor · ${report.overreachVersion} · ${tilde(report.cwd, { HOME: home })}`),
    "",
  ];
  for (const check of report.checks) {
    lines.push(`  ${paint[check.status](GLYPH[check.status])} ${check.message}`);
    for (const d of check.details ?? []) lines.push(c.dim(`    ${d}`));
    if (check.fix) lines.push(`    → ${check.fix}`);
  }
  const { problems, warnings } = report;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  lines.push(
    "",
    problems + warnings === 0
      ? c.green("No problems found.")
      : `${plural(problems, "problem")}, ${plural(warnings, "warning")}.`,
  );
  lines.push(
    c.dim(
      "What Overreach can't see: https://github.com/siddhi-244/overreach/blob/main/docs/limits.md",
    ),
  );
  return lines.join("\n") + "\n";
}
