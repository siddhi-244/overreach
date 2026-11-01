import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  analyze,
  redactReport,
  SEVERITIES,
  type FormatOption,
  type Report,
  type Severity,
} from "@overreach/core";
import type { Command } from "commander";
import { Option } from "commander";
import type { Context } from "../cli.js";
import { formatOption } from "../cli.js";
import { CliError, expandInputs, loadConfig, readTrace } from "../io.js";
import { renderReport, severitySummary } from "../render/report.js";

export interface AnalyzeOpts {
  format: FormatOption;
  config?: string;
  out?: string;
  json?: boolean;
  failOn?: Severity;
  redact?: boolean;
}

export function registerAnalyze(program: Command, ctx: Context): void {
  program
    .command("analyze")
    .description("analyze one or more agent traces (globs allowed)")
    .argument("<trace...>", "trace files")
    .addOption(formatOption())
    .option(
      "--config <path>",
      "config file (default: overreach.config.yaml in the working directory)",
    )
    .option("--out <report.json>", "write the JSON report to a file")
    .option("--json", "print the machine-readable report to stdout")
    .option("--redact", "mask emails, phone numbers, API keys and tokens in all output")
    .addOption(
      new Option(
        "--fail-on <severity>",
        "exit 1 if any finding is at or above this severity",
      ).choices(["critical", "high", "medium", "low"]),
    )
    .action(async (inputs: string[], opts: AnalyzeOpts) => {
      const reports = await runAnalyze(inputs, opts, ctx);
      emit(reports, opts, ctx);
    });
}

export async function runAnalyze(
  inputs: string[],
  opts: AnalyzeOpts,
  ctx: Context,
): Promise<Report[]> {
  const { io } = ctx;
  const files = await expandInputs(inputs, io.cwd);
  const { config } = loadConfig(opts.config, io.cwd);
  return files.map((file) => {
    const { trace, warnings, name } = readTrace(resolve(io.cwd, file), opts.format);
    const report = analyze(trace, { config, warnings, name });
    return opts.redact || config.redact ? redactReport(report) : report;
  });
}

export function emit(reports: Report[], opts: AnalyzeOpts, ctx: Context): void {
  const { io, c } = ctx;
  const payload = reports.length === 1 ? reports[0] : reports;
  if (opts.out) {
    writeFileSync(resolve(io.cwd, opts.out), JSON.stringify(payload, null, 2) + "\n");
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
    if (opts.out) io.stdout(c.dim(`Report written to ${opts.out}\n`));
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

export { CliError };
