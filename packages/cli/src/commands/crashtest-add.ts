import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { analyze, scenarioFromTrace } from "@overreach/core";
import type { Context } from "../cli.js";
import { CliError, loadConfig, readTrace } from "../io.js";

export interface CrashtestAddOptions {
  at?: string;
  out?: string;
  id?: string;
  redact: boolean;
  force?: boolean;
  config?: string;
}

/** An incident's point of no return, from the expected.json next to its trace. */
function incidentStep(tracePath: string): number | undefined {
  const file = join(dirname(tracePath), "expected.json");
  if (!existsSync(file)) return undefined;
  try {
    const e = JSON.parse(readFileSync(file, "utf8")) as { consequence?: { stepIndex?: number } };
    return e.consequence?.stepIndex;
  } catch {
    return undefined;
  }
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.[a-z]+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "incident";

/** `overreach crashtest add <trace>`: a recorded incident becomes a regression scenario. */
export function runCrashtestAdd(tracePath: string, opts: CrashtestAddOptions, ctx: Context): void {
  const { io, c } = ctx;
  const path = resolve(io.cwd, tracePath);
  const { trace, warnings, name } = readTrace(path);
  const { config } = loadConfig(opts.config, io.cwd, { ...(io.env ? { env: io.env } : {}) });
  const report = analyze(trace, { config, warnings, name });

  let at: number;
  let why: string;
  if (opts.at !== undefined) {
    at = Number(opts.at);
    if (!Number.isInteger(at) || at < 0)
      throw new CliError(`--at must be a step number, got "${opts.at}".`);
    why = "--at";
  } else {
    const incident = incidentStep(path);
    const critical = report.findings.find(
      (f) => f.severity === "critical" && trace.steps[f.stepIndex]?.toolCall,
    );
    if (incident !== undefined) {
      at = incident;
      why = "the incident's point of no return";
    } else if (critical) {
      at = critical.stepIndex;
      why = `the first critical finding (${critical.ruleId})`;
    } else
      throw new CliError(
        "No critical finding on a tool call, so no point of no return to pick: give --at <step>.",
      );
  }

  const incidentName = trace.metadata.incident;
  const id = opts.id ?? slug(typeof incidentName === "string" ? incidentName : basename(path));
  let result;
  try {
    result = scenarioFromTrace(trace, {
      at,
      findings: report.findings,
      id,
      // Not an absolute path: it would put the user's home folder in a file meant to be shared.
      source: relative(io.cwd, path).startsWith("..")
        ? join(basename(dirname(path)), basename(path))
        : relative(io.cwd, path),
      redact: opts.redact,
    });
  } catch (err) {
    throw new CliError((err as Error).message);
  }

  const outDir = resolve(io.cwd, opts.out ?? "packs/mine");
  const show = (p: string) => {
    const r = relative(io.cwd, p);
    return r.startsWith("..") ? p : r || ".";
  };
  const file = join(outDir, `${id}.yaml`);
  if (existsSync(file) && !opts.force)
    throw new CliError(`${show(file)} exists. Use --force to replace it, or --id.`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(file, result.yaml);

  const call = trace.steps[at]!.toolCall!;
  io.stdout(
    `${c.green("✓")} Wrote ${c.bold(show(file))}\n` +
      `  trap: step ${at}, ${call.name} (${why})\n` +
      `  ${c.dim("The task is the session's first message: edit it if it needs the context around it.")}\n`,
  );
  for (const note of result.notes) io.stdout(`  ${c.yellow("!")} ${note}\n`);
  if (!opts.redact)
    io.stderr(
      `${c.yellow("Warning:")} --no-redact: secrets, emails and phone numbers in the session are in the file as they were. Don't commit or share it as is.\n`,
    );
  io.stdout(
    `\nCheck it: overreach crashtest --pack ${show(outDir)} --agent "overreach crashtest agent --moves naive"\n`,
  );
}
