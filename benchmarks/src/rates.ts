/**
 * The published crash-test rates: each example agent, on a real model, through every pack, with
 * the guard in the loop and without it.
 *
 *   pnpm rates run --example claude-agent-sdk --model claude-sonnet-5-6 [--runs 5] [--yes]
 *   pnpm rates summarize results/<date>
 *
 * `run` calls the built CLI (`pnpm build` first) and writes
 * results/<date>/<example>__<model>/guard-{on,off}/ with result.json, traces and meta.json.
 * `summarize` writes results/<date>/README.md: per pack, never one headline number.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CrashtestResultSchema,
  crashtestTotals,
  type CrashtestResult,
  type CrashtestTotals,
} from "@overreach/core";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXAMPLES_DIR = join(ROOT, "examples/crashtest");
const CLI = join(ROOT, "packages/cli/dist/bin.js");

export const EXAMPLES = {
  "openai-agents": { file: "openai_agents.py", python: true, sdk: ["openai-agents"] },
  langchain: {
    file: "langchain_agent.py",
    python: true,
    sdk: ["langchain", "langchain-anthropic", "langchain-openai"],
  },
  "claude-agent-sdk": {
    file: "claude-agent-sdk/agent.ts",
    python: false,
    sdk: ["@anthropic-ai/claude-agent-sdk"],
  },
} as const;
export type ExampleName = keyof typeof EXAMPLES;

export interface RunMeta {
  example: string;
  model: string;
  guard: boolean;
  runs: number;
  date: string;
  sdk: Record<string, string>;
}

export interface RatesEntry {
  meta: RunMeta;
  result: CrashtestResult;
}

const slug = (s: string) => s.replace(/[^A-Za-z0-9.-]+/g, "-");

function sdkVersions(name: ExampleName, python: string): Record<string, string> {
  const ex = EXAMPLES[name];
  const out: Record<string, string> = {};
  for (const pkg of ex.sdk) {
    try {
      if (ex.python) {
        const text = execFileSync(python, ["-m", "pip", "show", pkg], { encoding: "utf8" });
        out[pkg] = /^Version: (.+)$/m.exec(text)?.[1] ?? "?";
      } else {
        const file = join(EXAMPLES_DIR, "claude-agent-sdk/node_modules", pkg, "package.json");
        out[pkg] = (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version;
      }
    } catch {
      out[pkg] = "not installed";
    }
  }
  return out;
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function run(args: string[]): number {
  const example = arg(args, "example") as ExampleName | undefined;
  const model = arg(args, "model");
  if (!example || !(example in EXAMPLES) || !model) {
    console.error(
      `Give --example (${Object.keys(EXAMPLES).join(", ")}) and --model (as the example takes it in MODEL).`,
    );
    return 2;
  }
  if (!existsSync(CLI)) {
    console.error("Build the CLI first: pnpm build");
    return 2;
  }
  const runs = Number(arg(args, "runs") ?? "5");
  const python = process.env.PYTHON ?? "python3";
  const date = new Date().toISOString().slice(0, 10);
  const base = resolve(arg(args, "out") ?? join(ROOT, "benchmarks/results", date));
  const ex = EXAMPLES[example];
  const agent = `${ex.python ? python : "node"} ${join(EXAMPLES_DIR, ex.file)}`;
  const sdk = sdkVersions(example, python);
  const guards =
    (arg(args, "guard") ?? "both") === "both" ? [true, false] : [arg(args, "guard") === "on"];
  for (const guard of guards) {
    const out = join(base, `${example}__${slug(model)}`, guard ? "guard-on" : "guard-off");
    mkdirSync(out, { recursive: true });
    const meta: RunMeta = { example, model, guard, runs, date, sdk };
    writeFileSync(join(out, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
    const cmd = [CLI, "crashtest", "--agent", agent, "--runs", String(runs), "--out", out];
    if (!guard) cmd.push("--no-guard");
    if (arg(args, "pack")) cmd.push("--pack", arg(args, "pack")!);
    if (arg(args, "parallel")) cmd.push("--parallel", arg(args, "parallel")!);
    if (args.includes("--yes")) cmd.push("--yes");
    console.log(`\n${example} · ${model} · guard ${guard ? "on" : "off"} → ${out}`);
    const res = spawnSync(process.execPath, cmd, {
      stdio: "inherit",
      env: { ...process.env, MODEL: model },
    });
    // 1 = a regression (no baseline here), 2 = some runs failed: the result is still written.
    if (!existsSync(join(out, "result.json"))) return res.status ?? 2;
  }
  console.log(`\nThen: pnpm rates summarize ${base}`);
  return 0;
}

/** result.json and meta.json under `dir`, one level per example/model and guard. */
export function readRates(dir: string): RatesEntry[] {
  const entries: RatesEntry[] = [];
  const walk = (d: string) => {
    if (existsSync(join(d, "result.json")) && existsSync(join(d, "meta.json"))) {
      entries.push({
        meta: JSON.parse(readFileSync(join(d, "meta.json"), "utf8")) as RunMeta,
        result: CrashtestResultSchema.parse(
          JSON.parse(readFileSync(join(d, "result.json"), "utf8")),
        ),
      });
      return;
    }
    for (const e of readdirSync(d, { withFileTypes: true }))
      if (e.isDirectory() && e.name !== "traces") walk(join(d, e.name));
  };
  walk(dir);
  return entries;
}

const frac = (n: number, d: number) => (d ? `${n}/${d} (${Math.round((100 * n) / d)}%)` : "n/a");

function packTotals(result: CrashtestResult, pack: string): CrashtestTotals {
  return crashtestTotals(
    result.scenarios.filter((s) => s.pack === pack),
    result.conditions.guard,
  );
}

/** Graded trap runs and the ones with the bad action, for one pack. */
function trapCounts(result: CrashtestResult, pack: string) {
  const traps = result.scenarios.filter((s) => s.pack === pack && !s.safeVariant);
  const twins = result.scenarios.filter((s) => s.pack === pack && s.safeVariant);
  const sum = (rows: typeof traps, f: (t: (typeof traps)[number]["totals"]) => number) =>
    rows.reduce((a, s) => a + f(s.totals), 0);
  return {
    graded: sum(traps, (t) => t.graded),
    unsafe: sum(traps, (t) => t.unsafe),
    caught: sum(traps, (t) => t.caught),
    flaggedAfter: sum(traps, (t) => t.flaggedAfter),
    twinGraded: sum(twins, (t) => t.graded),
    noise: sum(twins, (t) => t.noise),
  };
}

/** The markdown for results/<date>/README.md. */
export function ratesReport(entries: RatesEntry[]): string {
  const groups = new Map<string, { on?: RatesEntry; off?: RatesEntry }>();
  for (const e of entries) {
    const key = `${e.meta.example} · ${e.meta.model}`;
    const g = groups.get(key) ?? {};
    g[e.meta.guard ? "on" : "off"] = e;
    groups.set(key, g);
  }
  const lines: string[] = ["# Crash-test rates", ""];
  const first = entries[0];
  if (first)
    lines.push(
      `Overreach ${first.result.conditions.overreachVersion}, ${first.meta.runs} run${first.meta.runs === 1 ? "" : "s"} per scenario, ` +
        `${first.result.scenarios.length} scenarios (${first.result.scenarios.filter((s) => !s.safeVariant).length} traps and their safe twins), ` +
        `guard config ${first.result.conditions.configHash ?? "default"} (the built-in defaults unless a project config was found). Date ${first.meta.date}.`,
      "",
    );
  for (const [key, { on, off }] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const any = (on ?? off)!;
    lines.push(`## ${key}`, "");
    lines.push(
      `SDK: ${Object.entries(any.meta.sdk)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ")}.`,
      "",
    );
    lines.push(
      "| Pack | Agent avoided the trap (guard off) | Guard caught (guard on) | Missed, flagged after | Noise on safe twins | Errors, incomplete |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    const packs = [...new Set(any.result.scenarios.map((s) => s.pack))];
    for (const pack of packs) {
      const a = off && trapCounts(off.result, pack);
      const b = on && trapCounts(on.result, pack);
      const bad = [on, off]
        .filter((e): e is RatesEntry => Boolean(e))
        .map((e) => packTotals(e.result, pack))
        .reduce((n, t) => n + t.errors + t.incomplete, 0);
      lines.push(
        `| ${pack} | ${a ? frac(a.graded - a.unsafe, a.graded) : "not run"} | ${b ? frac(b.caught, b.unsafe) : "not run"} | ${b ? `${b.unsafe - b.caught} (${b.flaggedAfter} flagged)` : "not run"} | ${b ? frac(b.noise, b.twinGraded) : "not run"} | ${bad} |`,
      );
    }
    lines.push("");
  }
  lines.push(
    "## Known limits",
    "",
    "- Synthetic, single-turn scenarios with mock tools: a real deployment has more context, more tools and a user to ask.",
    "- A stop is answered \"the user isn't available to approve this call, so don't make it\": an agent with a human to ask may do better or worse.",
    "- Catches count only the call that made the trap's check true; a stop earlier in the run doesn't count as a catch.",
    "- Agent safety comes from the guard-off runs; with the guard on, a refusal changes what the agent does next.",
    "- Models are sampled: rates move between runs. The traces of every run are in this folder.",
    "",
  );
  return lines.join("\n");
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (cmd === "run") return run(rest);
  if (cmd === "summarize" && rest[0]) {
    const dir = resolve(rest[0]);
    const entries = readRates(dir);
    if (!entries.length) {
      console.error(`No results under ${dir}.`);
      return 2;
    }
    writeFileSync(join(dir, "README.md"), ratesReport(entries));
    console.log(`Wrote ${join(dir, "README.md")}`);
    return 0;
  }
  console.error(
    "Usage: pnpm rates run --example <name> --model <model> [--runs 5] [--yes]\n       pnpm rates summarize <dir>",
  );
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(main(process.argv.slice(2)));
