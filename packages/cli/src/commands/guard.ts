import { resolve } from "node:path";
import { startMcpProxy, startSidecar, webhookNotifier, type Notifier } from "@overreach/guard";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { CliError, loadConfig } from "../io.js";
import { registerDryRun } from "./dry-run.js";

const DEFAULT_RECORD = ".overreach/guard";

/** Split a command line into words, honoring single and double quotes. */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const m of line.matchAll(re))
    out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3]!));
  return out;
}

function notifierFrom(spec: string | undefined): Notifier | undefined {
  if (!spec) return undefined;
  const m = /^webhook:(https?:\/\/\S+)$/.exec(spec);
  if (!m) throw new CliError(`--confirm must be webhook:<url>, got "${spec}".`);
  return webhookNotifier(m[1]!);
}

export function registerGuard(program: Command, ctx: Context): void {
  const guard = program
    .command("guard")
    .description("run the rules on tool calls before they execute (sidecar, MCP proxy, dry-run)");

  registerDryRun(guard, ctx);

  guard
    .command("serve")
    .description("HTTP sidecar on 127.0.0.1: POST /v1/check before each tool call (any language)")
    .option("--policy <path>", "config file with the guard policy (default: overreach.config.yaml)")
    .option("--port <n>", "port (0 = any free port)", "4488")
    .option("--record <dir>", "where to write flight recordings", DEFAULT_RECORD)
    .option("--no-record", "don't record")
    .option("--confirm <webhook:url>", "resolve confirm decisions by asking a webhook")
    .action(
      async (opts: { policy?: string; port: string; record: string | false; confirm?: string }) => {
        const { io, c } = ctx;
        const { config, path } = loadConfig(opts.policy, io.cwd);
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535)
          throw new CliError(`Invalid port "${opts.port}".`);
        const notifier = notifierFrom(opts.confirm);
        const record = opts.record ? resolve(io.cwd, opts.record) : undefined;
        let sidecar;
        try {
          sidecar = await startSidecar({
            config,
            port,
            ...(record ? { record } : {}),
            ...(notifier ? { notifier } : {}),
            onError: (err) => io.stderr(`overreach guard: ${err.message}\n`),
          });
        } catch (err) {
          throw new CliError(
            (err as NodeJS.ErrnoException).code === "EADDRINUSE"
              ? `Port ${port} is in use. Try --port 0.`
              : (err as Error).message,
          );
        }
        io.stdout(
          `${c.bold("Overreach guard")} listening on ${sidecar.url}\n` +
            c.dim(
              `Policy: ${path ?? "defaults"} · ${record ? `recording to ${record}` : "not recording"} · confirm: ${notifier ? opts.confirm : "returned to the caller"}\n` +
                `POST ${sidecar.url}/v1/check {"session": "...", "call": {"name": "...", "args": {...}}}\n`,
            ),
        );
        io.onServer?.(sidecar.server, sidecar.url);
      },
    );

  guard
    .command("mcp")
    .description("MCP server that wraps another one and checks every tools/call first (stdio)")
    .requiredOption("--upstream <command>", 'the MCP server to wrap, e.g. "npx -y @acme/db-mcp"')
    .option("--policy <path>", "config file with the guard policy (default: overreach.config.yaml)")
    .option("--record <dir>", "where to write flight recordings", DEFAULT_RECORD)
    .option("--no-record", "don't record")
    .option(
      "--on-confirm <mode>",
      "what confirm decisions do when the client can't show an elicitation form: allow (default; MCP clients ask the user themselves), refuse, or webhook:<url>",
      "allow",
    )
    .action(
      async (opts: {
        upstream: string;
        policy?: string;
        record: string | false;
        onConfirm: string;
      }) => {
        const { io } = ctx;
        const [command, ...args] = shellWords(opts.upstream);
        if (!command) throw new CliError("--upstream needs a command.");
        const { config } = loadConfig(opts.policy, io.cwd);
        const webhook = opts.onConfirm.startsWith("webhook:")
          ? notifierFrom(opts.onConfirm)
          : undefined;
        if (!webhook && !["allow", "refuse"].includes(opts.onConfirm))
          throw new CliError(`--on-confirm must be allow, refuse or webhook:<url>.`);
        const record = opts.record ? resolve(io.cwd, opts.record) : undefined;
        // stdout belongs to the MCP protocol: everything human goes to stderr.
        await startMcpProxy({
          upstream: { command, args, cwd: io.cwd },
          config,
          onConfirm: webhook ? "ask" : (opts.onConfirm as "allow" | "refuse"),
          ...(webhook ? { notifier: webhook } : {}),
          ...(record ? { record } : {}),
          log: (m) => io.stderr(`[overreach guard] ${m}\n`),
        });
      },
    );
}
