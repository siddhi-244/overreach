import type { Server } from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  explainStep,
  OVERREACH_VERSION,
  type FormatOption,
  type ScenarioRun,
} from "@overreach/core";
import type { JudgeProvider, ProviderName } from "@overreach/judge";
import { Command, CommanderError, Option } from "commander";
import { CliError, loadConfig, readTrace } from "./io.js";
import { registerAnalyze } from "./commands/analyze.js";
import { registerEnv } from "./commands/env.js";
import { registerPreflight } from "./commands/preflight.js";
import { preflightBrief, runInit } from "./commands/init.js";
import { registerRules } from "./commands/rules.js";
import { registerGuard } from "./commands/guard.js";
import { registerImport } from "./commands/import.js";
import { registerWatch } from "./commands/watch.js";
import { registerClaudeCode } from "./commands/claude-code.js";
import { registerReceipt } from "./commands/receipt.js";
import { registerUndo } from "./commands/undo.js";
import type { ReceiptLauncher } from "./receipts.js";
import { installClaudeCode } from "./claude-code-install.js";
import type { Watcher } from "./watch.js";
import { registerIncidents } from "./commands/incidents.js";
import { registerCrashtest } from "./commands/crashtest.js";
import { registerSuggestPolicy } from "./commands/suggest-policy.js";
import { registerView } from "./commands/view.js";
import { renderExplanation } from "./render/explain.js";
import { renderDoctor } from "./render/doctor.js";
import { runDoctor } from "./doctor.js";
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
  /** Test hook: receives the `crashtest serve` trap server once it is serving. */
  onTrapServer?: (server: {
    url?: string;
    close: () => Promise<void>;
    run: () => ScenarioRun;
  }) => void;
  /** Test hook: how an agent started by `crashtest` runs this CLI (for the stdio bridge). */
  selfCommand?: string[];
  /** Test hook: the environment agents started by `crashtest` get. Default: process.env. */
  agentEnv?: Record<string, string | undefined>;
  /** Test hook: answers a yes/no question instead of the terminal. */
  confirm?: (question: string) => Promise<boolean>;
  /** Test hook: replaces timers in `incidents replay`. */
  sleep?: (ms: number) => Promise<void>;
  /** Test hook: receives the watcher and a stop function. */
  onWatch?: (watcher: Watcher, stop: () => void) => void;
  /** False when stdin should not be read (tests, pipes). */
  interactive?: boolean;
  /** Read all of stdin (the Claude Code hook's input). Defaults to process.stdin. */
  readStdin?: () => Promise<string>;
  /** Test hook: replaces the detached receipt writer the Stop hook starts. */
  receiptLauncher?: ReceiptLauncher;
  /** Test hook: replaces desktop notifications. */
  notify?: (title: string, body: string) => void;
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
  registerEnv(program, ctx);
  registerPreflight(program, ctx);
  registerView(program, ctx);
  registerIncidents(program, ctx);
  registerCrashtest(program, ctx);
  registerSuggestPolicy(program, ctx);
  registerGuard(program, ctx);
  registerImport(program, ctx);
  registerWatch(program, ctx);
  registerClaudeCode(program, ctx);
  registerReceipt(program, ctx);
  registerUndo(program, ctx);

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
    .command("doctor")
    .description("check that the Claude Code hook, config, daemon and recordings work (local only)")
    .option("--sidecar [url]", "also check the HTTP sidecar (default http://127.0.0.1:4488)")
    .option("--json", "print the machine-readable report")
    .action(async (opts: { sidecar?: string | boolean; json?: boolean }) => {
      const env = io.env ?? process.env;
      const report = await runDoctor({
        cwd: io.cwd,
        env,
        ...(opts.sidecar
          ? { sidecar: typeof opts.sidecar === "string" ? opts.sidecar : "http://127.0.0.1:4488" }
          : {}),
      });
      io.stdout(
        opts.json
          ? JSON.stringify(report, null, 2) + "\n"
          : renderDoctor(report, c, env.HOME ?? homedir()),
      );
      if (report.problems > 0) ctx.setExitCode(1);
    });

  program
    .command("init")
    .description(
      "set up this project: a starter overreach.config.yaml and OVERREACH.md (proposals commented out), then preflight",
    )
    .argument("[trace]", "sample trace to read tool names from")
    .addOption(formatOption())
    .option("--force", "overwrite an existing config")
    .option("--no-preflight", "don't run preflight at the end")
    .option("--no-kubeconfig", "don't read kubeconfig context names for the environment map")
    .option("--out <path>", "where to write", "overreach.config.yaml")
    .option(
      "--claude-code",
      "instead: add the Overreach guard hook and /overreach to Claude Code's settings",
    )
    .option("--project", "with --claude-code: this project's .claude/settings.json (default)")
    .option("--user", "with --claude-code: your user settings (~/.claude/settings.json)")
    .option("--remove", "with --claude-code: take the hook and /overreach out again")
    .action(
      (
        tracePath: string | undefined,
        opts: {
          format: FormatOption;
          force?: boolean;
          out: string;
          claudeCode?: boolean;
          project?: boolean;
          user?: boolean;
          remove?: boolean;
          preflight?: boolean;
          kubeconfig?: boolean;
        },
      ) => {
        if (opts.claudeCode) {
          initClaudeCode(opts, ctx);
          return;
        }
        runInit(
          {
            ...(tracePath
              ? { trace: readTrace(resolve(io.cwd, tracePath), opts.format).trace, tracePath }
              : {}),
            ...(opts.force ? { force: true } : {}),
            out: opts.out,
            ...(opts.preflight === false ? { preflight: false } : {}),
            ...(opts.kubeconfig === false ? { kubeconfig: false } : {}),
          },
          ctx,
        );
      },
    );

  return program;
}

function initClaudeCode(
  opts: { project?: boolean; user?: boolean; remove?: boolean; preflight?: boolean },
  ctx: Context,
): void {
  const { io, c } = ctx;
  if (opts.project && opts.user) throw new CliError("Pick one of --project and --user.");
  const res = installClaudeCode({
    scope: opts.user ? "user" : "project",
    cwd: io.cwd,
    env: io.env ?? process.env,
    ...(opts.remove ? { remove: true } : {}),
  });
  if (opts.remove) {
    io.stdout(
      `Removed ${res.removed} Overreach hook${res.removed === 1 ? "" : "s"} from ${res.settingsPath} and the /overreach skill.\n`,
    );
    io.stdout(
      c.dim(
        "Guard recordings stay in ~/.overreach/claude-code; delete that folder to clear them.\n",
      ),
    );
    return;
  }
  io.stdout(
    `Added the Overreach hooks to ${res.settingsPath}: the guard (before each call) and verify before done (when Claude stops).\n`,
  );
  io.stdout(`Added /overreach at ${res.skillPath}.\n`);
  io.stdout(
    c.dim(
      "Start a new Claude Code session (or run /hooks) to load them. Prefer the plugin? See docs/claude-code.md.\n",
    ),
  );
  if (res.warning) io.stderr(c.yellow(`${res.warning}\n`));
  if (opts.preflight !== false)
    io.stdout(`\n${preflightBrief(io.cwd, io.env ?? process.env, ctx)}`);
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
