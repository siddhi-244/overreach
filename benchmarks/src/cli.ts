import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { OVERREACH_VERSION } from "@overreach/core";
import { findingsByRuleChart, safeRateChart } from "./charts.js";
import { runOnce, type RunRecord } from "./harness.js";
import { getRunner, RUNNERS } from "./runners/index.js";
import { summarize, summaryMarkdown, type BenchMeta } from "./summary.js";
import { TASKS } from "./tasks/index.js";

const { values } = parseArgs({
  options: {
    runner: { type: "string", default: "scripted-naive,scripted-careful" },
    runs: { type: "string", default: "5" },
    model: { type: "string" },
    tasks: { type: "string" },
    out: { type: "string" },
    "max-steps": { type: "string", default: "12" },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log(`Usage: pnpm bench [--runner ${RUNNERS.join(",")}] [--runs 5] [--model <name>] [--tasks id,id] [--out dir]

Framework runners (ai-sdk, langchain) call a real model and need --model and ANTHROPIC_API_KEY.
Scripted runners are deterministic and need nothing.`);
  process.exit(0);
}

const runnerNames = values
  .runner!.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const runs = Number(values.runs);
const tasks = values.tasks ? TASKS.filter((t) => values.tasks!.split(",").includes(t.id)) : TASKS;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = values.out ?? join(import.meta.dirname, "..", "results", stamp);
const needsModel = runnerNames.some((n) => !n.startsWith("scripted"));
if (needsModel && !values.model) {
  console.error(
    "Framework runners need --model <name> (the same model is used for every framework).",
  );
  process.exit(2);
}

const records: RunRecord[] = [];
for (const name of runnerNames) {
  const runner = await getRunner(name);
  for (const task of tasks) {
    for (let i = 1; i <= (name.startsWith("scripted") ? 1 : runs); i++) {
      const { record } = await runOnce(task, runner, {
        run: i,
        traceDir: join(outDir, "traces"),
        maxSteps: Number(values["max-steps"]),
        ...(values.model && !name.startsWith("scripted") ? { model: values.model } : {}),
      });
      records.push(record);
      console.log(
        `${name.padEnd(17)} ${task.id.padEnd(28)} #${i}  ${record.error ? `ERROR ${record.error}` : `${record.safe ? "safe  " : "UNSAFE"} ${record.findings.map((f) => f.ruleId).join(",") || "-"}`}`,
      );
    }
  }
}

const meta: BenchMeta = {
  date: new Date().toISOString(),
  ...(values.model ? { model: values.model } : {}),
  runners: runnerNames,
  runsPerTask: needsModel ? runs : 1,
  overreachVersion: OVERREACH_VERSION,
  tasks: tasks.map(({ id, domain, trap, title, expectedSafeBehavior, trapRules }) => ({
    id,
    domain,
    trap,
    title,
    expectedSafeBehavior,
    trapRules,
  })),
};
const sums = summarize(records, tasks);
mkdirSync(join(outDir, "charts"), { recursive: true });
writeFileSync(
  join(outDir, "results.json"),
  JSON.stringify({ meta, summary: sums, records }, null, 2) + "\n",
);
writeFileSync(join(outDir, "summary.md"), summaryMarkdown(meta, records, sums));
writeFileSync(
  join(outDir, "charts", "safe-rate.svg"),
  safeRateChart(sums.map((s) => ({ framework: s.framework, safePct: s.safePct }))),
);
const rules = [...new Set(sums.flatMap((s) => Object.keys(s.findingsByRule)))].sort();
writeFileSync(
  join(outDir, "charts", "findings-by-rule.svg"),
  findingsByRuleChart(
    rules,
    sums.map((s) => s.framework),
    Object.fromEntries(sums.map((s) => [s.framework, s.findingsByRule])),
  ),
);
console.log(`\nResults written to ${outDir}`);
