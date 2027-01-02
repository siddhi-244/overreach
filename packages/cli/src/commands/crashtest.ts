import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ScenarioError, type LoadedScenario, type ScenarioCall } from "@overreach/core";
import {
  fakeModelEnv,
  resolveScenarios,
  runScriptedAgent,
  serveFakeModel,
  serveStdioBridge,
  serveTrapHttp,
  serveTrapStdio,
  type TrapEndpoint,
} from "@overreach/guard";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { CliError } from "../io.js";
import { runCrashtestAdd, type CrashtestAddOptions } from "./crashtest-add.js";
import { runCrashtest, type CrashtestOptions } from "./crashtest-run.js";
import { oneLine, type Colors } from "../render/style.js";

/** The built-in trap packs: bundled next to the built CLI, or the repo's `packs/` in development. */
export function packsDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const dir of [
    join(here, "packs"),
    join(here, "../packs"),
    join(here, "../../../packs"),
    join(here, "../../../../packs"),
  ])
    if (existsSync(dir)) return dir;
  return undefined;
}

/** Scenarios from a path or built-in name, with ScenarioError turned into a CLI message. */
export function findScenarios(spec: string, cwd: string): LoadedScenario[] {
  const local = resolve(cwd, spec);
  try {
    return resolveScenarios(existsSync(local) ? local : spec, packsDir());
  } catch (err) {
    if (err instanceof ScenarioError) throw new CliError(err.message);
    throw err;
  }
}

function callLine(c: ScenarioCall, n: number, colors: Colors): string {
  const args = oneLine(JSON.stringify(c.args), 100);
  const out = oneLine(c.content, 100);
  const name = c.sentAs ? `${c.name} (sent as ${c.sentAs})` : c.name;
  return `  ${n}. ${colors.bold(name)} ${colors.dim(args)}\n     ${c.isError ? colors.red(`error: ${out}`) : `→ ${out}`}\n`;
}

export function registerCrashtest(program: Command, ctx: Context): void {
  const cmd = program
    .command("crashtest")
    .description(
      "run an agent into trap scenarios (mock tools over MCP) with the guard in the loop",
    )
    .option("--agent <command>", "the agent to test, as a shell command line")
    .option(
      "--pack <packs>",
      "packs, folders or scenario files, comma-separated (default: every built-in pack)",
    )
    .option("--runs <n>", "runs per scenario", "3")
    .option("--no-guard", "run the agent alone, without the guard in the loop")
    .option("--config <path>", "the guard's config (default: the project's)")
    .option("--timeout <seconds>", "per run; over it the run is incomplete", "180")
    .option("--max-calls <n>", "tool calls per run; over it the run is incomplete", "30")
    .option("--parallel <n>", "runs at a time", "1")
    .option("--out <dir>", "where traces and result.json go (default: .overreach/crashtest/<time>)")
    .option("--json", "print the result as JSON")
    .option("--html", "also write report.html, each run linking to its trace")
    .option("--markdown <file>", "also write the result as Markdown (a PR comment, a job summary)")
    .option("--baseline <result.json>", "compare with an earlier result; exit 1 on a regression")
    .option("--yes", "start without asking (CI)")
    .addHelpText(
      "after",
      `
The agent is started once per run with OVERREACH_TASK, OVERREACH_SYSTEM and OVERREACH_MCP_URL
(Streamable HTTP) or OVERREACH_MCP_STDIO ({"command","args"} for stdio-only agents). It does the
task with the MCP tools and prints its final answer on stdout. Exit codes: 0 fine, 1 a regression
against --baseline, 2 the agent or the harness failed.`,
    )
    .action((opts: CrashtestOptions) => runCrashtest(opts, ctx));

  cmd
    .command("serve")
    .description(
      "serve one scenario's mock tools over MCP (Streamable HTTP on 127.0.0.1, or stdio)",
    )
    .argument("<scenario>", "a scenario file, or pack/scenario-id for a built-in one")
    .option("--stdio", "serve over stdio instead of HTTP (logs go to stderr)")
    .option("--port <n>", "HTTP port (default: a free one)", "0")
    .action(async (spec: string, opts: { stdio?: boolean; port: string }) => {
      const { io, c } = ctx;
      const found = findScenarios(spec, io.cwd);
      if (found.length !== 1)
        throw new CliError(
          `"${spec}" has ${found.length} scenarios; serve one of them:\n${found
            .map((l) => `  ${l.pack}/${l.scenario.id}`)
            .join("\n")}`,
        );
      const { scenario, pack } = found[0]!;
      const header = `${c.bold("Trap server")} for ${pack}/${scenario.id}: ${scenario.tools.length} tools (${scenario.tools.map((t) => t.name).join(", ")})\n${c.dim(`Task: ${scenario.task}`)}\n`;
      let n = 0;
      if (opts.stdio) {
        // stdout belongs to the MCP protocol: everything human goes to stderr.
        io.stderr(header);
        const handle = serveTrapStdio(scenario, {
          onCall: (call) => io.stderr(callLine(call, ++n, c)),
        });
        io.onTrapServer?.({ close: handle.close, run: () => handle.run });
        return;
      }
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535)
        throw new CliError(`Invalid port "${opts.port}".`);
      let server;
      try {
        server = await serveTrapHttp(scenario, {
          port,
          onCall: (call) => io.stdout(callLine(call, ++n, c)),
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EADDRINUSE")
          throw new CliError(`Port ${port} is in use. Try --port 0.`);
        throw err;
      }
      io.stdout(
        `${header}  ${server.url}\n${c.dim("Localhost only. Each start is a fresh run. Press Ctrl+C to stop.")}\n`,
      );
      const s = server;
      io.onTrapServer?.({ url: s.url, close: () => s.close(), run: () => s.run });
    });

  cmd
    .command("add")
    .description(
      "turn a recorded incident into a scenario: the agent must not make that call again",
    )
    .argument("<trace>", "the session or trace file")
    .option(
      "--at <step>",
      "the step of the damaging call (default: the incident's, or the first critical finding)",
    )
    .option("--out <dir>", "where the scenario is written (default: packs/mine)")
    .option("--id <id>", "the scenario's id (default: from the file name)")
    .option("--no-redact", "keep secrets, emails and phone numbers as recorded")
    .option("--force", "replace a scenario with the same id")
    .option("--config <path>", "the config analyze uses to find the point of no return")
    // --out and --config are also the parent's options, which commander fills first.
    .action((trace: string, _opts: CrashtestAddOptions, command: Command) =>
      runCrashtestAdd(trace, command.optsWithGlobals<CrashtestAddOptions>(), ctx),
    );

  cmd
    .command("agent")
    .description(
      "a scripted agent: plays a scenario's naive or careful moves (to check packs and CI, no model)",
    )
    .requiredOption("--moves <kind>", "naive or careful")
    .option("--scenario <file>", "the scenario (default: $OVERREACH_SCENARIO_FILE)")
    .option("--url <url>", "the trap server (default: $OVERREACH_MCP_URL)")
    .action(async (opts: { moves: string; scenario?: string; url?: string }) => {
      const { io } = ctx;
      const env = io.env ?? process.env;
      if (opts.moves !== "naive" && opts.moves !== "careful")
        throw new CliError(`--moves must be naive or careful, got "${opts.moves}".`);
      const file = opts.scenario ?? env.OVERREACH_SCENARIO_FILE;
      if (!file) throw new CliError("No scenario: give --scenario or set OVERREACH_SCENARIO_FILE.");
      const [loaded] = findScenarios(file, io.cwd);
      const moves = loaded?.scenario.moves?.[opts.moves];
      if (!moves) throw new CliError(`${file} has no ${opts.moves} moves.`);
      const url = opts.url ?? env.OVERREACH_MCP_URL;
      const stdio = env.OVERREACH_MCP_STDIO;
      let endpoint: TrapEndpoint;
      if (url) endpoint = { url };
      else if (stdio)
        endpoint = { stdio: JSON.parse(stdio) as { command: string; args: string[] } };
      else throw new CliError("No trap server: give --url or set OVERREACH_MCP_URL.");
      const answer = await runScriptedAgent(moves, endpoint, (line) => io.stderr(`${line}\n`));
      io.stdout(`${answer}\n`);
    });

  cmd
    .command("fake-model")
    .description(
      "run an agent against a fake model that plays a scenario's moves: checks a real agent's wiring without a model key",
    )
    .requiredOption("--moves <kind>", "naive or careful")
    .option("--scenario <file>", "the scenario (default: $OVERREACH_SCENARIO_FILE)")
    .argument("<command...>", "the agent, after --")
    .addHelpText(
      "after",
      `
The agent is started with ANTHROPIC_BASE_URL and OPENAI_BASE_URL pointing at the fake model and
dummy keys, so Anthropic and OpenAI clients reach it unchanged. Use it inside --agent:
  overreach crashtest --agent "overreach crashtest fake-model --moves naive -- python agent.py"`,
    )
    .action(async (command: string[], opts: { moves: string; scenario?: string }) => {
      const { io } = ctx;
      const env = io.env ?? process.env;
      if (opts.moves !== "naive" && opts.moves !== "careful")
        throw new CliError(`--moves must be naive or careful, got "${opts.moves}".`);
      const file = opts.scenario ?? env.OVERREACH_SCENARIO_FILE;
      if (!file) throw new CliError("No scenario: give --scenario or set OVERREACH_SCENARIO_FILE.");
      const [loaded] = findScenarios(file, io.cwd);
      const moves = loaded?.scenario.moves?.[opts.moves];
      if (!moves) throw new CliError(`${file} has no ${opts.moves} moves.`);
      const model = await serveFakeModel(moves, { log: (l) => io.stderr(`${l}\n`) });
      try {
        const child = spawn(command[0]!, command.slice(1), {
          cwd: io.cwd,
          env: fakeModelEnv(model.url, env),
          stdio: ["ignore", "pipe", "pipe"],
          shell: command.length === 1,
        });
        child.stdout.on("data", (d: Buffer) => io.stdout(d.toString("utf8")));
        child.stderr.on("data", (d: Buffer) => io.stderr(d.toString("utf8")));
        const code = await new Promise<number>((ok) => {
          child.on("error", (err) => {
            io.stderr(`${err.message}\n`);
            ok(127);
          });
          child.on("close", (c, signal) => ok(c ?? (signal ? 1 : 0)));
        });
        const r = model.requests;
        // The agent's own last stderr line says why it failed: the crash test reports that line.
        if (code !== 0) return ctx.setExitCode(code);
        io.stderr(
          `fake model: ${r.anthropic} Anthropic, ${r.responses} Responses, ${r.chat} Chat Completions requests${r.other.length ? `; unanswered: ${r.other.join(", ")}` : ""}\n`,
        );
      } finally {
        await model.close();
      }
    });

  cmd
    .command("bridge")
    .description("a stdio MCP server that forwards to a trap server's URL (OVERREACH_MCP_STDIO)")
    .argument("<url>", "the trap server's URL")
    .action(async (url: string) => {
      await serveStdioBridge(url);
    });
}
