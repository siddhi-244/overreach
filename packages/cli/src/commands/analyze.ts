import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  analyze,
  redactReport,
  SEVERITIES,
  type FormatOption,
  type Report,
  type ResolvedConfig,
  type Severity,
} from "@overreach/core";
import {
  analyzeWithJudge,
  API_KEY_ENV,
  createProvider,
  type JudgeProvider,
  type ProviderName,
} from "@overreach/judge";
import { DiskCache } from "@overreach/judge/node";
import type { Command } from "commander";
import { Option } from "commander";
import type { Context } from "../cli.js";
import { formatOption } from "../cli.js";
import { findClaudeSession } from "../claude-code.js";
import { CliError, expandInputs, loadConfig, readTrace } from "../io.js";
import { renderReport, severitySummary } from "../render/report.js";
import { reportHtml } from "../viewer.js";

export interface AnalyzeOpts {
  format: FormatOption;
  config?: string;
  out?: string;
  json?: boolean;
  failOn?: Severity;
  redact?: boolean;
  html?: string;
  /** Provider name, or false for --no-judge. */
  judge?: ProviderName | false;
  judgeModel?: string;
  maxJudgeCalls?: string;
  /** `latest`, a session id, or true (= latest). */
  claudeCode?: string | true;
}

export function registerAnalyze(program: Command, ctx: Context): void {
  program
    .command("analyze")
    .description("analyze one or more agent traces (globs allowed)")
    .argument("[trace...]", "trace files (or use --claude-code)")
    .option(
      "--claude-code [session]",
      "analyze a Claude Code session: latest (default) or a session id",
    )
    .addOption(formatOption())
    .option(
      "--config <path>",
      "config file (default: overreach.config.yaml in the working directory)",
    )
    .option("--out <report.json>", "write the JSON report to a file")
    .option("--json", "print the machine-readable report to stdout")
    .option("--html <report.html>", "write a self-contained HTML report")
    .option("--redact", "mask emails, phone numbers, API keys and tokens in all output")
    .addOption(
      new Option(
        "--fail-on <severity>",
        "exit 1 if any finding is at or above this severity",
      ).choices(["critical", "high", "medium", "low"]),
    )
    .addOption(
      new Option("--judge <provider>", "run the LLM judge with this provider").choices([
        "anthropic",
        "openai",
      ]),
    )
    .option("--no-judge", "deterministic checks only")
    .option("--judge-model <name>", "model for the judge (or judge.model in config)")
    .option("--max-judge-calls <n>", "stop calling the judge after n uncached calls")
    .action(async (inputs: string[], opts: AnalyzeOpts) => {
      const reports = await runAnalyze(inputs, opts, ctx);
      emit(reports, opts, ctx);
    });
}

interface JudgeSetup {
  provider: JudgeProvider;
  maxCalls?: number;
}

/** Decide whether the judge runs. Missing keys turn it off with a hint; a missing model is an error. */
export function resolveJudge(
  opts: AnalyzeOpts,
  config: ResolvedConfig,
  ctx: Context,
): JudgeSetup | undefined {
  const { io, c } = ctx;
  const env = io.env ?? process.env;
  if (opts.judge === false) return undefined;
  const providerName = (typeof opts.judge === "string" ? opts.judge : config.judge.provider) as
    ProviderName | undefined;
  const hint = (msg: string) => {
    if (!opts.json) io.stderr(c.dim(`${msg}\n`));
  };
  if (!providerName) {
    hint(
      "Judge off: deterministic checks only. Add --judge anthropic|openai --judge-model <model> (and an API key) for semantic checks.",
    );
    return undefined;
  }
  const keyVar = API_KEY_ENV[providerName];
  if (!env[keyVar] && !io.createJudgeProvider) {
    hint(`Judge off: ${keyVar} is not set. Running deterministic checks only.`);
    return undefined;
  }
  const model = opts.judgeModel ?? config.judge.model;
  if (!model)
    throw new CliError(
      "The judge needs a model: pass --judge-model <name> or set judge.model in overreach.config.yaml.",
    );
  const maxCallsRaw = opts.maxJudgeCalls ?? config.judge.maxCalls;
  const maxCalls = maxCallsRaw === undefined ? undefined : Number(maxCallsRaw);
  if (maxCalls !== undefined && (!Number.isInteger(maxCalls) || maxCalls < 0)) {
    throw new CliError(`--max-judge-calls must be a non-negative integer, got "${maxCallsRaw}".`);
  }
  const provider =
    io.createJudgeProvider?.(providerName, model) ??
    createProvider({ provider: providerName, model });
  return { provider, ...(maxCalls !== undefined ? { maxCalls } : {}) };
}

export async function runAnalyze(
  inputs: string[],
  opts: AnalyzeOpts,
  ctx: Context,
): Promise<Report[]> {
  const { io } = ctx;
  const files = await expandInputs(inputs, io.cwd);
  if (opts.claudeCode) files.push(claudeCodeInput(opts.claudeCode, ctx));
  if (files.length === 0)
    throw new CliError("Give a trace file, or --claude-code to analyze a Claude Code session.");
  const { config } = loadConfig(opts.config, io.cwd);
  const judge = resolveJudge(opts, config, ctx);
  const cache = new DiskCache(join(io.cwd, ".overreach", "cache"));
  const reports: Report[] = [];
  for (const file of files) {
    const { trace, warnings, name } = readTrace(resolve(io.cwd, file), opts.format);
    const report = judge
      ? await analyzeWithJudge(trace, {
          config,
          warnings,
          name,
          judge: {
            provider: judge.provider,
            cache,
            ...(judge.maxCalls !== undefined ? { maxCalls: judge.maxCalls } : {}),
          },
        })
      : analyze(trace, { config, warnings, name });
    reports.push(opts.redact || config.redact ? redactReport(report) : report);
  }
  return reports;
}

/** Resolve `--claude-code [session]` to a transcript path, noting fallbacks on stderr. */
export function claudeCodeInput(spec: string | true, ctx: Context): string {
  const { session, note } = findClaudeSession(
    spec === true ? "latest" : spec,
    ctx.io.cwd,
    ctx.io.env ?? process.env,
  );
  if (note) ctx.io.stderr(ctx.c.dim(`${note}\n`));
  return session.path;
}

export function emit(reports: Report[], opts: AnalyzeOpts, ctx: Context): void {
  const { io, c } = ctx;
  const payload = reports.length === 1 ? reports[0] : reports;
  if (opts.out) {
    writeFileSync(resolve(io.cwd, opts.out), JSON.stringify(payload, null, 2) + "\n");
  }
  const htmlFiles: string[] = [];
  if (opts.html) {
    reports.forEach((r, i) => {
      const target =
        reports.length === 1
          ? opts.html!
          : opts.html!.replace(
              /(\.html?)?$/i,
              `-${(r.trace.name ?? String(i)).replace(/\.(jsonl?|json)$/i, "").replace(/[^\w.-]+/g, "_")}.html`,
            );
      writeFileSync(resolve(io.cwd, target), reportHtml(r));
      htmlFiles.push(target);
    });
  }
  if (opts.json) {
    io.stdout(JSON.stringify(payload, null, 2) + "\n");
  } else {
    for (const r of reports) io.stdout(renderReport(r, c) + "\n");
    if (reports.length > 1) {
      const total = Object.fromEntries(
        SEVERITIES.map((s) => [
          s,
          reports.reduce((n, r) => n + r.summary.findingsBySeverity[s], 0),
        ]),
      ) as Record<Severity, number>;
      io.stdout(c.bold(`${reports.length} traces · `) + severitySummary(total, c) + "\n");
    }
    const judgeErrors = [...new Set(reports.flatMap((r) => r.judge?.errors ?? []))];
    for (const e of judgeErrors) io.stderr(`overreach: judge: ${e}\n`);
    if (opts.out) io.stdout(c.dim(`Report written to ${opts.out}\n`));
    for (const f of htmlFiles) io.stdout(c.dim(`HTML report written to ${f}\n`));
  }
  if (opts.failOn) {
    const threshold = SEVERITIES.indexOf(opts.failOn);
    const failing = reports
      .flatMap((r) => r.findings)
      .filter((f) => SEVERITIES.indexOf(f.severity) <= threshold);
    if (failing.length > 0) {
      if (!opts.json)
        io.stderr(`overreach: ${failing.length} finding(s) at or above ${opts.failOn}.\n`);
      ctx.setExitCode(1);
    }
  }
}
