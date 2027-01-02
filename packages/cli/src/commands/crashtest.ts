import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ScenarioError, type LoadedScenario, type ScenarioCall } from "@overreach/core";
import { resolveScenarios, serveTrapHttp, serveTrapStdio } from "@overreach/guard";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { CliError } from "../io.js";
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
    .description("run an agent into trap scenarios: mock tools served over MCP");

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
}
