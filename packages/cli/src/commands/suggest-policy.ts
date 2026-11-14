import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyze, suggestPolicy, type FormatOption, type Trace } from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { formatOption } from "../cli.js";
import { asReport, CliError, loadConfig, readText, readTrace } from "../io.js";

export function registerSuggestPolicy(program: Command, ctx: Context): void {
  program
    .command("suggest-policy")
    .description(
      "write a guard policy that would have blocked every critical/high finding in a trace or report",
    )
    .argument("<trace-or-report>", "trace file or Overreach report JSON")
    .addOption(formatOption())
    .option("--config <path>", "config the trace is analyzed and verified with")
    .option("--out <path>", "write the policy to a file instead of stdout")
    .action((input: string, opts: { format: FormatOption; config?: string; out?: string }) => {
      const { io, c } = ctx;
      const path = resolve(io.cwd, input);
      const { config } = loadConfig(opts.config, io.cwd);
      const report = asReport(readText(path));
      let trace: Trace;
      let findings;
      if (report) {
        if (!report.steps)
          throw new CliError(
            "This report was saved without trace steps, so the policy can't be verified.",
          );
        trace = {
          id: report.trace.id,
          source: report.trace.source,
          metadata: report.trace.metadata,
          tools: report.tools ?? [],
          steps: report.steps,
        };
        findings = report.findings;
      } else {
        const loaded = readTrace(path, opts.format);
        trace = loaded.trace;
        findings = analyze(trace, {
          config,
          warnings: loaded.warnings,
          interventions: false,
        }).findings;
      }
      const policy = suggestPolicy(findings, trace, config);
      if (opts.out) writeFileSync(resolve(io.cwd, opts.out), policy.yaml);
      else io.stdout(policy.yaml);
      const n = policy.covers.length + policy.uncovered.length;
      io.stderr(
        c.dim(
          n === 0
            ? "No critical or high findings.\n"
            : `Verified by replaying the trace through the guard: blocks ${policy.covers.length} of ${n} critical/high finding${n === 1 ? "" : "s"}` +
                (policy.uncovered.length > 0
                  ? `; ${policy.uncovered.length} ${policy.uncovered.length === 1 ? "is" : "are"} about a message no guard can stop (listed in the policy comments).\n`
                  : ".\n") +
                (opts.out ? `Wrote ${opts.out}.\n` : ""),
        ),
      );
    });
}
