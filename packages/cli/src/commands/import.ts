import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { traceToJsonl, type FormatOption } from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { formatOption } from "../cli.js";
import { CliError, readTrace } from "../io.js";
import { claudeCodeInput } from "./analyze.js";

export function registerImport(program: Command, ctx: Context): void {
  program
    .command("import")
    .description(
      "convert a trace (Anthropic, OpenAI, Claude Code, Langfuse, OpenTelemetry) to Overreach native JSONL",
    )
    .argument("[source]", "trace or export file (or use --claude-code)")
    .addOption(formatOption())
    .option(
      "--claude-code [session]",
      "import a Claude Code session: latest (default) or a session id",
    )
    .option("--out <path>", "write to a file instead of stdout")
    .action(
      (
        sourceArg: string | undefined,
        opts: { format: FormatOption; claudeCode?: string | true; out?: string },
      ) => {
        const { io, c } = ctx;
        const source = opts.claudeCode ? claudeCodeInput(opts.claudeCode, ctx) : sourceArg;
        if (!source) throw new CliError("Give a file to import, or --claude-code.");
        const { trace, warnings } = readTrace(resolve(io.cwd, source), opts.format);
        const jsonl = traceToJsonl(trace);
        if (opts.out) writeFileSync(resolve(io.cwd, opts.out), jsonl);
        else io.stdout(jsonl);
        io.stderr(
          c.dim(
            `Imported ${trace.steps.length} steps from ${trace.source}${warnings.length ? ` (${warnings.length} parse note${warnings.length === 1 ? "" : "s"})` : ""}${opts.out ? ` to ${opts.out}` : ""}.\n`,
          ),
        );
      },
    );
}
