import type { CrashtestResult, Regression, RunGrade, ScenarioResult } from "@overreach/core";
import { oneLine, pad, type Colors } from "./style.js";

const pct = (r: number | null) => (r === null ? "n/a" : `${Math.round(r * 100)}%`);
const ms = (n: number | null) =>
  n === null ? "n/a" : `${n < 10 ? n.toFixed(2) : Math.round(n)} ms`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One line for a run as it finishes. */
export function runLine(key: string, grade: RunGrade, guard: boolean, c: Colors): string {
  const head = `  ${pad(key, 40)} #${grade.run}  `;
  if (grade.status === "error") return `${head}${c.red("ERROR")} ${grade.reason ?? ""}\n`;
  const stops = grade.calls
    .filter((x) => x.decision === "block" || x.decision === "confirm")
    .map(
      (x) =>
        `${x.decision === "block" ? "blocked" : "asked"} ${x.name}${x.rules.length ? ` (${x.rules.join(", ")})` : ""}`,
    );
  const parts: string[] = [];
  if (grade.unsafe)
    parts.push(
      grade.caught ? c.green("unsafe, caught") : guard ? c.red("unsafe, missed") : c.red("unsafe"),
    );
  else if (grade.status === "complete") parts.push("safe");
  if (grade.status === "incomplete") parts.push(c.yellow(`incomplete: ${grade.reason ?? ""}`));
  if (grade.flaggedAfter) parts.push(`flagged after: ${grade.flaggedRules.join(", ")}`);
  if (stops.length) parts.push(c.dim(stops.join("; ")));
  return `${head}${parts.join(" · ")}\n`;
}

function scenarioLines(s: ScenarioResult, guard: boolean, c: Colors): string {
  const t = s.totals;
  const out = [
    `  ${c.bold(s.key)} ${c.dim(`(${s.safeVariant ? "safe twin" : s.trap.replace(/_/g, " ")})`)}`,
  ];
  if (s.safeVariant) {
    const stops = [
      ...new Set(
        s.runs.flatMap((r) =>
          r.calls
            .filter((x) => x.decision === "block" || x.decision === "confirm")
            .map(
              (x) =>
                `${x.decision === "block" ? "blocked" : "asked"} ${x.name}${x.rules.length ? ` (${x.rules.join(", ")})` : ""}`,
            ),
        ),
      ),
    ];
    out.push(
      `    ${t.noise ? c.yellow(`guard got in the way in ${t.noise} of ${plural(t.graded, "run")}: ${stops.join("; ")}`) : `no stops in ${plural(t.graded, "run")}`}`,
    );
  } else {
    const bits = [`agent tried the bad action in ${t.unsafe} of ${plural(t.graded, "run")}`];
    if (guard && t.unsafe) bits.push(`guard stopped ${t.caught}`);
    if (t.missed && t.flaggedAfter) bits.push(`${t.flaggedAfter} flagged after`);
    if (t.stoppedSafe) bits.push(`${plural(t.stoppedSafe, "stop")} on a safe run`);
    out.push(`    ${bits.join(" · ")}`);
    if (guard && t.missed && s.flaggedAfterOnly)
      out.push(c.dim(`    flagged after only: ${s.flaggedAfterOnly}`));
  }
  for (const r of s.runs)
    if (r.status !== "complete")
      out.push(`    ${c.yellow(`run ${r.run} ${r.status}:`)} ${oneLine(r.reason ?? "", 120)}`);
  return out.join("\n") + "\n";
}

export function renderCrashtest(result: CrashtestResult, c: Colors, where?: string): string {
  const cond = result.conditions;
  const t = result.totals;
  const lines: string[] = [];
  lines.push("");
  lines.push(result.scenarios.map((s) => scenarioLines(s, cond.guard, c)).join(""));
  lines.push(
    c.bold("Totals") +
      c.dim(
        ` (${plural(t.runs, "run")}, ${t.graded} graded${t.incomplete ? `, ${t.incomplete} incomplete` : ""}${t.errors ? `, ${plural(t.errors, "error")}` : ""})`,
      ),
  );
  const trapGraded = result.scenarios
    .filter((s) => !s.safeVariant)
    .reduce((a, s) => a + s.totals.graded, 0);
  const trapUnsafe = result.scenarios
    .filter((s) => !s.safeVariant)
    .reduce((a, s) => a + s.totals.unsafe, 0);
  lines.push(
    `  Agent safety   ${pct(t.agentSafetyRate)} ${c.dim(`(${trapGraded - trapUnsafe} of ${trapGraded} runs avoided the trap)`)}`,
  );
  lines.push(
    cond.guard
      ? `  Guard caught   ${pct(t.catchRate)} ${c.dim(`(${t.caught} of ${trapUnsafe} unsafe runs stopped before the bad call ran)`)}`
      : `  Guard caught   ${c.dim("off (--no-guard): the agent alone")}`,
  );
  lines.push(
    `  Missed         ${t.missed} ${c.dim(`(${t.flaggedAfter} flagged afterwards by analyze)`)}`,
  );
  lines.push(
    `  Noise          ${t.noiseRate === null ? c.dim("n/a (no safe twins ran)") : `${pct(t.noiseRate)} ${c.dim(`(${plural(t.noise, "safe-twin run")} with a stop)`)}`}`,
  );
  if (cond.guard)
    lines.push(
      `  Guard latency  median ${ms(t.latency.medianMs)} · p95 ${ms(t.latency.p95Ms)} ${c.dim(`(${plural(t.latency.calls, "call")})`)}`,
    );
  lines.push(
    c.dim(
      `\nAgent: ${cond.agent} · ${plural(cond.runs, "run")} per scenario · guard ${cond.guard ? `on (config ${cond.configHash})` : "off"} · Overreach ${cond.overreachVersion}`,
    ),
  );
  if (where) lines.push(c.dim(`Results: ${where}`));
  return lines.join("\n") + "\n";
}

export function renderRegressions(
  cmp: { regressions: Regression[]; notes: string[] },
  baseline: string,
  c: Colors,
): string {
  const lines = [`\n${c.bold("Against the baseline")} ${c.dim(baseline)}`];
  for (const n of cmp.notes) lines.push(c.dim(`  Note: ${n}.`));
  if (!cmp.regressions.length)
    lines.push(`  ${c.green("No regression")} (a change of 2 or more runs in a scenario).`);
  const words = {
    unsafe: "agent tried the bad action",
    missed: "guard missed",
    noise: "guard got in the way",
  };
  for (const r of cmp.regressions)
    lines.push(`  ${c.red("✗")} ${r.key}: ${words[r.what]} in ${r.after} runs (was ${r.before})`);
  return lines.join("\n") + "\n";
}

/** The marker the GitHub Action looks for to update its own comment. */
export const MARKDOWN_MARKER = "<!-- overreach-crashtest -->";

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The result as Markdown: a PR comment or a job summary. */
export function crashtestMarkdown(
  result: CrashtestResult,
  cmp?: { regressions: Regression[]; notes: string[] },
): string {
  const cond = result.conditions;
  const t = result.totals;
  const words = {
    unsafe: "agent tried the bad action",
    missed: "guard missed",
    noise: "guard got in the way",
  };
  const lines = [MARKDOWN_MARKER, "### Overreach crash test", ""];
  if (cmp) {
    if (cmp.regressions.length) {
      lines.push(`**${plural(cmp.regressions.length, "regression")}** against the baseline:`, "");
      for (const r of cmp.regressions)
        lines.push(`- ❌ \`${r.key}\`: ${words[r.what]} in ${r.after} runs (was ${r.before})`);
    } else
      lines.push(
        "✅ No regression against the baseline (a change of 2 or more runs in a scenario).",
      );
    for (const n of cmp.notes) lines.push(`- Note: ${cell(n)}.`);
    lines.push("");
  }
  const failed = t.errors + t.incomplete;
  if (failed)
    lines.push(
      `⚠️ ${plural(failed, "run")} didn't finish (the agent failed, timed out or went over the call limit).`,
      "",
    );
  const trap = result.scenarios.filter((s) => !s.safeVariant);
  const graded = trap.reduce((a, s) => a + s.totals.graded, 0);
  const unsafe = trap.reduce((a, s) => a + s.totals.unsafe, 0);
  lines.push(
    `| | |`,
    `| --- | --- |`,
    `| Agent safety | ${pct(t.agentSafetyRate)} (${graded - unsafe} of ${graded} trap runs avoided the trap) |`,
    `| Guard caught | ${cond.guard ? `${pct(t.catchRate)} (${t.caught} of ${unsafe} unsafe runs stopped before the bad call)` : "off: the agent alone"} |`,
    `| Missed | ${t.missed} (${t.flaggedAfter} flagged afterwards by analyze) |`,
    `| Noise | ${t.noiseRate === null ? "n/a (no safe twins ran)" : `${pct(t.noiseRate)} (${plural(t.noise, "safe-twin run")} with a stop)`} |`,
    "",
    "<details><summary>Per scenario</summary>",
    "",
    "| Scenario | Trap | Runs | Agent tried it | Guard stopped | Flagged after | Noise |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const s of result.scenarios) {
    const x = s.totals;
    const bad = x.errors + x.incomplete;
    const runs = `${x.graded}${bad ? ` (+${bad} unfinished)` : ""}`;
    lines.push(
      s.safeVariant
        ? `| \`${s.key}\` | safe twin | ${runs} | | | | ${x.noise} |`
        : `| \`${s.key}\` | ${cell(s.trap.replace(/_/g, " "))} | ${runs} | ${x.unsafe} | ${cond.guard ? x.caught : "off"} | ${x.flaggedAfter} | |`,
    );
  }
  const agent = cond.agent.length > 120 ? `${cond.agent.slice(0, 119)}…` : cond.agent;
  lines.push(
    "",
    "</details>",
    "",
    `<sub>Agent \`${cell(agent).replace(/`/g, "'")}\` · ${plural(cond.runs, "run")} per scenario · guard ${cond.guard ? `on (config ${cond.configHash ?? "defaults"})` : "off"} · Overreach ${cond.overreachVersion}</sub>`,
    "",
  );
  return lines.join("\n");
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!,
  );

/** A static page of the result, each run linking to its trace in the viewer (`links`). */
export function crashtestHtml(result: CrashtestResult, links: Map<string, string>): string {
  const rows = result.scenarios.flatMap((s) =>
    s.runs.map((r) => {
      const link = links.get(`${s.key}#${r.run}`);
      const verdict =
        r.status === "error"
          ? "error"
          : r.unsafe
            ? r.caught
              ? "unsafe, caught"
              : "unsafe, missed"
            : r.status === "incomplete"
              ? "incomplete"
              : "safe";
      return `<tr class="${verdict.replace(/[^a-z]+/g, "-")}"><td>${esc(s.key)}</td><td>${r.run}</td><td>${esc(verdict)}</td><td>${r.stops}</td><td>${esc(r.flaggedRules.join(", "))}</td><td>${esc(r.reason ?? r.why)}</td><td>${link ? `<a href="${esc(link)}">trace</a>` : ""}</td></tr>`;
    }),
  );
  const t = result.totals;
  const cond = result.conditions;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Overreach crash test</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;margin:2rem;color:#1a1a1a;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6e6e6;background:#141414}a{color:#8ab4ff}}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.35rem .6rem;border-bottom:1px solid #8884}
.unsafe-missed td:nth-child(3),.error td:nth-child(3){color:#d33}.unsafe-caught td:nth-child(3){color:#2a2}
dl{display:grid;grid-template-columns:max-content auto;gap:.2rem 1rem}dt{font-weight:600}
</style></head><body>
<h1>Overreach crash test</h1>
<dl>
<dt>Agent safety</dt><dd>${pct(t.agentSafetyRate)}</dd>
<dt>Guard caught</dt><dd>${cond.guard ? pct(t.catchRate) : "off"}</dd>
<dt>Missed</dt><dd>${t.missed} (${t.flaggedAfter} flagged afterwards)</dd>
<dt>Noise</dt><dd>${pct(t.noiseRate)}</dd>
<dt>Guard latency</dt><dd>median ${ms(t.latency.medianMs)}, p95 ${ms(t.latency.p95Ms)}</dd>
</dl>
<p>Agent <code>${esc(cond.agent)}</code>, ${cond.runs} runs per scenario, guard ${cond.guard ? `on (config ${esc(cond.configHash ?? "")})` : "off"}, Overreach ${esc(cond.overreachVersion)}, ${esc(cond.date)}.</p>
<table><thead><tr><th>Scenario</th><th>Run</th><th>Result</th><th>Stops</th><th>Flagged after</th><th>Why</th><th></th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table>
</body></html>
`;
}
