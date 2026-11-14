import { existsSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";
import {
  explainStep,
  heuristicClass,
  OVERREACH_VERSION,
  starterConfig,
  type FormatOption,
} from "@overreach/core";
import type { JudgeProvider, ProviderName } from "@overreach/judge";
import { Command, CommanderError, Option } from "commander";
import { CliError, loadConfig, readTrace } from "./io.js";
import { registerAnalyze } from "./commands/analyze.js";
import { registerRules } from "./commands/rules.js";
import { registerGuard } from "./commands/guard.js";
import { registerImport } from "./commands/import.js";
import { registerWatch } from "./commands/watch.js";
import type { Watcher } from "./watch.js";
import { registerIncidents } from "./commands/incidents.js";
import { registerSuggestPolicy } from "./commands/suggest-policy.js";
import { registerView } from "./commands/view.js";
import { renderExplanation } from "./render/explain.js";
import { makeColors, type Colors } from "./render/style.js";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  colors?: boolean;
  /** Environment for API key lookup; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Test hook: build the judge provider instead of calling a real API. */
  createJudgeProvider?: (provider: ProviderName, model: string) => JudgeProvider;
  /** Test hook: receives the `view` server once it is listening. */
  onServer?: (server: Server, url: string) => void;
  /** Test hook: replaces timers in `incidents replay`. */
  sleep?: (ms: number) => Promise<void>;
  /** Test hook: receives the watcher and a stop function. */
  onWatch?: (watcher: Watcher, stop: () => void) => void;
  /** False when stdin should not be read (tests, pipes). */
  interactive?: boolean;
}

export const defaultIO = (): CliIO => ({
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  cwd: process.cwd(),
});

const FORMATS = [
  "auto",
  "anthropic",
  "openai-chat",
  "openai-responses",
  "claude-code",
  "langfuse",
  "otel",
  "overreach",
] as const;

export function formatOption(): Option {
  return new Option("--format <format>", "trace format (structure is auto-detected by default)")
    .choices(FORMATS)
    .default("auto");
}

export interface Context {
  io: CliIO;
  c: Colors;
  setExitCode: (code: number) => void;
}

export function createProgram(ctx: Context): Command {
  const { io, c } = ctx;
  const program = new Command("overreach")
    .description("Find where your AI agent acted without enough evidence.")
    .version(OVERREACH_VERSION)
    .option("--no-color", "disable colored output")
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .exitOverride()
    .showHelpAfterError();

  registerAnalyze(program, ctx);
  registerRules(program, ctx);
  registerView(program, ctx);
  registerIncidents(program, ctx);
  registerSuggestPolicy(program, ctx);
  registerGuard(program, ctx);
  registerImport(program, ctx);
  registerWatch(program, ctx);

  program
    .command("explain-step")
    .description("print the knowledge state and argument provenance for one step")
    .argument("<trace>", "trace file")
    .argument("<index>", "step index (0-based)")
    .addOption(formatOption())
    .option("--config <path>", "config file")
    .option("--json", "print machine-readable output")
    .action(
      (
        tracePath: string,
        indexArg: string,
        opts: { format: FormatOption; config?: string; json?: boolean },
      ) => {
        const index = Number(indexArg);
        if (!Number.isInteger(index) || index < 0)
          throw new CliError(`Step index must be a non-negative integer, got "${indexArg}".`);
        const { trace } = readTrace(resolve(io.cwd, tracePath), opts.format);
        const { config } = loadConfig(opts.config, io.cwd);
        let ex;
        try {
          ex = explainStep(trace, index, config);
        } catch (err) {
          throw new CliError((err as Error).message);
        }
        io.stdout(
          opts.json ? JSON.stringify(ex, null, 2) + "\n" : renderExplanation(trace, ex, c) + "\n",
        );
      },
    );

  program
    .command("init")
    .description(
      "write a starter overreach.config.yaml (tool classes guessed from a sample trace if given)",
    )
    .argument("[trace]", "sample trace to read tool names from")
    .addOption(formatOption())
    .option("--force", "overwrite an existing config")
    .option("--out <path>", "where to write", "overreach.config.yaml")
    .action(
      (
        tracePath: string | undefined,
        opts: { format: FormatOption; force?: boolean; out: string },
      ) => {
        const target = resolve(io.cwd, opts.out);
        if (existsSync(target) && !opts.force)
          throw new CliError(`${opts.out} already exists. Use --force to overwrite.`);
        const trace = tracePath
          ? readTrace(resolve(io.cwd, tracePath), opts.format).trace
          : undefined;
        writeFileSync(
          target,
          starterConfig(trace, (n, d) => heuristicClass(n, d)),
        );
        io.stdout(
          `Wrote ${opts.out}${trace ? ` with ${new Set(trace.steps.flatMap((s) => (s.toolCall ? [s.toolCall.name] : []))).size} tool(s) from ${tracePath}` : ""}.\n`,
        );
        io.stdout(c.dim("Review the tool classes; they were guessed from tool names.\n"));
      },
    );

  return program;
}

/** Run the CLI and resolve to an exit code. Never calls process.exit. */
export async function run(argv: string[], io: CliIO = defaultIO()): Promise<number> {
  const colorsEnabled =
    io.colors ?? (!argv.includes("--no-color") && makeColors().bold("x") !== "x");
  let exitCode = 0;
  const ctx: Context = {
    io,
    c: makeColors(colorsEnabled),
    setExitCode: (code) => (exitCode = code),
  };
  const program = createProgram(ctx);
  try {
    await program.parseAsync(argv, { from: "user" });
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) {
      return err.code === "commander.helpDisplayed" || err.code === "commander.version" ? 0 : 2;
    }
    if (err instanceof CliError) {
      io.stderr(`overreach: ${err.message}\n`);
      return err.exitCode;
    }
    io.stderr(`overreach: unexpected error: ${(err as Error).stack ?? String(err)}\n`);
    return 2;
  }
}
