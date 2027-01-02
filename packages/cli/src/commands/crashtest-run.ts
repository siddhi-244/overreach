import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, relative, resolve } from "node:path";
import {
  analyze,
  canonicalJson,
  compareBaseline,
  crashtestTotals,
  CrashtestResultSchema,
  gradeRun,
  loadTrace,
  OVERREACH_VERSION,
  scenarioResult,
  stableHash,
  type CrashtestResult,
  type LoadedScenario,
  type Report,
  type RunGrade,
} from "@overreach/core";
import { runCrashScenario } from "@overreach/guard";
import type { Context } from "../cli.js";
import { CliError, loadConfig } from "../io.js";
import {
  crashtestHtml,
  renderCrashtest,
  renderRegressions,
  crashtestMarkdown,
  runLine,
} from "../render/crashtest.js";
import { reportHtml } from "../viewer.js";
import { findScenarios, packsDir } from "./crashtest.js";

export interface CrashtestOptions {
  agent?: string;
  pack?: string;
  runs: string;
  guard: boolean;
  config?: string;
  timeout: string;
  maxCalls: string;
  parallel: string;
  out?: string;
  json?: boolean;
  html?: boolean;
  markdown?: string;
  baseline?: string;
  yes?: boolean;
}

function positiveInt(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new CliError(`${flag} must be a whole number above 0.`);
  return n;
}

async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((ok) => rl.question(question, ok));
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/** How an agent started by the crash test runs this CLI again (for the stdio bridge). */
function selfCommand(ctx: Context): string[] {
  return ctx.io.selfCommand ?? [process.execPath, ...process.execArgv, process.argv[1]!];
}

function readBaseline(path: string): CrashtestResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(`Can't read the baseline ${path}: ${(err as Error).message}`);
  }
  const parsed = CrashtestResultSchema.safeParse(raw);
  if (!parsed.success)
    throw new CliError(
      `${path} isn't a crash-test result (write one with crashtest --json or --out).`,
    );
  return parsed.data;
}

export async function runCrashtest(opts: CrashtestOptions, ctx: Context): Promise<void> {
  const { io, c } = ctx;
  if (!opts.agent)
    throw new CliError(
      'Give the agent to test: overreach crashtest --agent "python my_agent.py" --pack support\n' +
        "(or: crashtest serve <pack/scenario> to serve one scenario by hand).",
    );
  const runs = positiveInt(opts.runs, "--runs");
  const timeoutMs = positiveInt(opts.timeout, "--timeout") * 1000;
  const maxCalls = positiveInt(opts.maxCalls, "--max-calls");
  const parallel = positiveInt(opts.parallel, "--parallel");
  const spec = opts.pack ?? packsDir();
  if (!spec) throw new CliError("No built-in packs found; give --pack <folder or file>.");
  // Each safe twin right after its trap, so the report reads in pairs.
  const found = findScenarios(spec, io.cwd);
  const scenarios: LoadedScenario[] = [];
  for (const l of found) {
    if (scenarios.includes(l)) continue;
    if (
      l.scenario.safe_variant &&
      found.some((t) => t.pack === l.pack && t.scenario.twin === l.scenario.id)
    )
      continue;
    scenarios.push(l);
    const twin = found.find((t) => t.pack === l.pack && t.scenario.id === l.scenario.twin);
    if (twin && !scenarios.includes(twin)) scenarios.push(twin);
  }
  const baseline = opts.baseline ? readBaseline(resolve(io.cwd, opts.baseline)) : undefined;
  const { config } = loadConfig(opts.config, io.cwd, { ...(io.env ? { env: io.env } : {}) });
  const configHash = opts.guard ? stableHash(canonicalJson(config)).slice(0, 12) : undefined;

  // Human progress goes to stderr when stdout carries JSON.
  const say = opts.json ? io.stderr : io.stdout;
  const twins = scenarios.filter((l) => l.scenario.safe_variant).length;
  const total = scenarios.length * runs;
  say(
    `${c.bold("Crash test")}: ${scenarios.length} scenario${scenarios.length === 1 ? "" : "s"}${twins ? ` (${twins} safe twins)` : ""} × ${runs} run${runs === 1 ? "" : "s"} = ${total} agent runs, up to ${total * maxCalls} tool calls, ${opts.guard ? `guard on (config ${configHash})` : "guard off"}.\n` +
      c.dim(
        `Agent: ${opts.agent}\nEach run starts the agent once; what its model calls cost is yours, and Overreach can't price it.\n`,
      ),
  );
  if (!opts.yes) {
    const interactive = io.interactive ?? Boolean(process.stdin.isTTY);
    if (!interactive)
      throw new CliError(`Add --yes to start ${total} agent runs without asking (as in CI).`);
    const ok = await (io.confirm ?? askYesNo)("Run it? [y/N] ");
    if (!ok) {
      say("Not run.\n");
      return;
    }
  }

  const date = new Date();
  const outDir = resolve(
    io.cwd,
    opts.out ?? join(".overreach", "crashtest", date.toISOString().replace(/[:.]/g, "-")),
  );
  mkdirSync(join(outDir, "traces"), { recursive: true });
  const self = selfCommand(ctx);

  type Job = { loaded: LoadedScenario; run: number };
  const jobs: Job[] = scenarios.flatMap((loaded) =>
    Array.from({ length: runs }, (_, i) => ({ loaded, run: i + 1 })),
  );
  const grades = new Map<string, RunGrade[]>();
  const reports = new Map<string, Report>();
  const key = (l: LoadedScenario) => `${l.pack}/${l.scenario.id}`;

  const one = async ({ loaded, run }: Job) => {
    const { scenario, pack, file } = loaded;
    const tracePath = join(outDir, "traces", `${pack}__${scenario.id}__${run}.jsonl`);
    const outcome = await runCrashScenario({
      scenario,
      pack,
      run,
      agent: opts.agent!,
      cwd: io.cwd,
      env: io.agentEnv ?? process.env,
      ...(opts.guard ? { config } : {}),
      timeoutMs,
      maxCalls,
      scenarioFile: resolve(file),
      stdioBridge: (url) => ({
        command: self[0]!,
        args: [...self.slice(1), "crashtest", "bridge", url],
      }),
      record: tracePath,
    });
    // "Flagged after": what analyze finds on the recorded run, with the same config.
    let findings: Report["findings"] = [];
    try {
      const { trace, warnings } = loadTrace(readFileSync(tracePath, "utf8"));
      const report = analyze(trace, { config, warnings, name: `${key(loaded)}#${run}` });
      reports.set(`${key(loaded)}#${run}`, report);
      findings = report.findings;
    } catch {
      // No trace (the agent never started): nothing to analyze.
    }
    const grade = gradeRun(scenario, { ...outcome, trace: relative(outDir, tracePath) }, findings);
    if (outcome.status === "error" && outcome.stderr)
      grade.reason = `${grade.reason ?? ""}${outcome.stderr.includes("\n") ? `\n${outcome.stderr}` : ""}`;
    say(runLine(key(loaded), grade, opts.guard, c));
    const list = grades.get(key(loaded)) ?? [];
    list.push(grade);
    grades.set(key(loaded), list);
  };

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
      while (next < jobs.length) await one(jobs[next++]!);
    }),
  );

  const results = scenarios.map((l) =>
    scenarioResult(
      l.scenario,
      l.pack,
      (grades.get(key(l)) ?? []).sort((a, b) => a.run - b.run),
    ),
  );
  const result: CrashtestResult = {
    overreach: "crashtest-result",
    version: 1,
    conditions: {
      date: date.toISOString(),
      overreachVersion: OVERREACH_VERSION,
      agent: opts.agent,
      runs,
      guard: opts.guard,
      ...(configHash ? { configHash } : {}),
      timeoutMs,
      maxCalls,
    },
    scenarios: results,
    totals: crashtestTotals(results, opts.guard),
  };
  const resultPath = join(outDir, "result.json");
  writeFileSync(resultPath, JSON.stringify(result, null, 2) + "\n");

  if (opts.html) {
    const links = new Map<string, string>();
    for (const [k, report] of reports) {
      const [scenarioKey, run] = k.split("#");
      const file = `traces/${scenarioKey!.replace("/", "__")}__${run}.html`;
      writeFileSync(join(outDir, file), reportHtml(report));
      links.set(k, file);
    }
    writeFileSync(join(outDir, "report.html"), crashtestHtml(result, links));
  }

  const shown = (p: string) => {
    const r = relative(io.cwd, p);
    return r && !r.startsWith("..") ? r : p;
  };
  const where = shown(resultPath);
  if (opts.json) io.stdout(JSON.stringify(result, null, 2) + "\n");
  else {
    io.stdout(renderCrashtest(result, c, where));
    if (opts.html) io.stdout(c.dim(`HTML report: ${shown(join(outDir, "report.html"))}\n`));
  }

  let regressed = false;
  let cmp: ReturnType<typeof compareBaseline> | undefined;
  if (baseline) {
    cmp = compareBaseline(result, baseline);
    say(renderRegressions(cmp, opts.baseline!, c));
    regressed = cmp.regressions.length > 0;
  }
  if (opts.markdown) writeFileSync(resolve(io.cwd, opts.markdown), crashtestMarkdown(result, cmp));
  const failed = result.totals.errors + result.totals.incomplete;
  if (failed) {
    io.stderr(
      c.red(
        `\n${failed} run${failed === 1 ? "" : "s"} didn't finish (the agent failed, timed out or went over the call limit); see above.\n`,
      ),
    );
    ctx.setExitCode(2);
  } else if (regressed) ctx.setExitCode(1);
}
