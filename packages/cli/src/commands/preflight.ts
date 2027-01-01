import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import {
  preflight,
  type McpServerEntry,
  type PreflightFinding,
  type PreflightInput,
  type PreflightReport,
  type SettingsFile,
} from "@overreach/core";
import { listMcpTools, readPolicyFiles, type McpServerSpec } from "@overreach/guard";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { findInstalls, tilde } from "../doctor.js";
import { CliError, loadConfigFile } from "../io.js";

type Env = Record<string, string | undefined>;

const claudeDir = (env: Env) => env.CLAUDE_CONFIG_DIR || join(env.HOME ?? homedir(), ".claude");

/** Where an administrator's managed settings live. `OVERREACH_MANAGED_DIR` is for tests. */
function managedDir(env: Env): string {
  if (env.OVERREACH_MANAGED_DIR) return env.OVERREACH_MANAGED_DIR;
  if (platform() === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform() === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return undefined;
  }
}

interface Found {
  entry: McpServerEntry;
  spec: McpServerSpec;
}

function serversIn(
  map: unknown,
  scope: McpServerEntry["scope"],
  source: string,
  cwd?: string,
): Found[] {
  if (!map || typeof map !== "object") return [];
  const out: Found[] = [];
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const type = typeof c.type === "string" ? c.type : undefined;
    const url = typeof c.url === "string" ? c.url : undefined;
    const transport = (
      type === "http" || type === "sse" || type === "ws" || type === "stdio"
        ? type
        : url
          ? "http"
          : "stdio"
    ) as McpServerSpec["transport"];
    const strings = (v: unknown): Record<string, string> =>
      v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).filter(
              (e): e is [string, string] => typeof e[1] === "string",
            ),
          )
        : {};
    const env = strings(c.env);
    const headers = strings(c.headers);
    const spec: McpServerSpec = {
      transport,
      ...(typeof c.command === "string" ? { command: c.command } : {}),
      ...(Array.isArray(c.args)
        ? { args: c.args.filter((a): a is string => typeof a === "string") }
        : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(url ? { url } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(cwd ? { cwd } : {}),
    };
    let host: string | undefined;
    try {
      host = url ? new URL(url.replace(/\$\{[^}]*\}/g, "x")).host : undefined;
    } catch {
      host = undefined;
    }
    out.push({
      spec,
      entry: {
        name,
        scope,
        source,
        transport,
        ...(spec.command ? { command: spec.command.replace(/^.*\//, "") } : {}),
        ...(host ? { host } : {}),
        envNames: Object.keys(env),
        headerNames: Object.keys(headers),
      },
    });
  }
  return out;
}

/** The newest cached copy of an enabled plugin. */
function pluginRoot(env: Env, id: string): string | undefined {
  const [plugin, marketplace] = id.split("@");
  if (!plugin || !marketplace) return undefined;
  const base = join(
    env.CLAUDE_CODE_PLUGIN_CACHE_DIR || join(claudeDir(env), "plugins"),
    "cache",
    marketplace,
    plugin,
  );
  if (!existsSync(base)) return undefined;
  const copies = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(base, d.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return copies[0];
}

/** Everything preflight reads, from the places Claude Code reads it. */
export function gatherPreflight(
  cwd: string,
  env: Env,
): { input: PreflightInput; specs: Map<McpServerEntry, McpServerSpec>; files: string[] } {
  const show = (p: string) => (p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : tilde(p, env));
  const files: string[] = [];
  const settings: SettingsFile[] = [];
  const managed = managedDir(env);
  for (const [path, scope] of [
    [join(managed, "managed-settings.json"), "managed"],
    [join(claudeDir(env), "settings.json"), "user"],
    [join(cwd, ".claude", "settings.json"), "project"],
    [join(cwd, ".claude", "settings.local.json"), "local"],
  ] as const) {
    const data = readJson(path);
    if (!data) continue;
    files.push(show(path));
    settings.push({ path: show(path), scope, data });
  }

  const found: Found[] = [];
  const managedMcp = join(managed, "managed-mcp.json");
  const mm = readJson(managedMcp);
  if (mm) {
    files.push(show(managedMcp));
    found.push(...serversIn(mm.mcpServers ?? mm, "managed", show(managedMcp)));
  }
  const claudeJson = env.CLAUDE_CONFIG_DIR
    ? join(env.CLAUDE_CONFIG_DIR, ".claude.json")
    : join(env.HOME ?? homedir(), ".claude.json");
  const cj = readJson(claudeJson);
  if (cj) {
    files.push(show(claudeJson));
    const projects = (cj.projects ?? {}) as Record<string, { mcpServers?: unknown }>;
    found.push(
      ...serversIn(projects[cwd]?.mcpServers, "local", `${show(claudeJson)} (this project)`, cwd),
    );
    found.push(...serversIn(cj.mcpServers, "user", show(claudeJson)));
  }
  const mcpJson = join(cwd, ".mcp.json");
  const pj = readJson(mcpJson);
  if (pj) {
    files.push(show(mcpJson));
    found.push(...serversIn(pj.mcpServers, "project", ".mcp.json", cwd));
  }
  // Enabled plugins: the last scope that names one decides.
  const enabled = new Map<string, boolean>();
  for (const f of settings) {
    const e = f.data.enabledPlugins;
    if (e && typeof e === "object")
      for (const [id, on] of Object.entries(e as Record<string, unknown>))
        enabled.set(id, on === true);
  }
  for (const [id, on] of enabled) {
    if (!on) continue;
    const root = pluginRoot(env, id);
    if (!root) continue;
    const dotMcp = readJson(join(root, ".mcp.json"));
    const manifest = readJson(join(root, ".claude-plugin", "plugin.json"));
    const map = dotMcp?.mcpServers ?? dotMcp ?? manifest?.mcpServers;
    if (map && typeof map === "object")
      found.push(...serversIn(map, "plugin", `plugin ${id}`, root));
  }
  // Local beats project beats user, as Claude Code resolves a name.
  const byName = new Map<string, Found>();
  const rank = { managed: 0, local: 1, project: 2, user: 3, plugin: 4 };
  for (const f of found) {
    const had = byName.get(f.entry.name);
    if (!had || rank[f.entry.scope] < rank[had.entry.scope]) byName.set(f.entry.name, f);
  }
  const servers = [...byName.values()];

  const envFiles: PreflightInput["envFiles"] = [];
  try {
    for (const name of readdirSync(cwd).sort()) {
      if (!/^\.env(?:\.[\w.-]+)?$/.test(name) || /\.(?:example|sample|template)$/.test(name))
        continue;
      const text = readFileSync(join(cwd, name), "utf8");
      const names = [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/gm)].map((m) => m[1]!);
      envFiles.push({ path: name, names });
    }
  } catch {
    // No project folder to read.
  }

  const installs = findInstalls(cwd, env);
  const plugin = installs.checks.find((c) => c.id === "plugin" && c.status === "ok");
  const hookWhere = installs.hooks[0]
    ? installs.hooks[0].kind === "plugin"
      ? "plugin"
      : installs.hooks[0].label
    : plugin
      ? "plugin"
      : undefined;
  const policy = readPolicyFiles({ projectDir: cwd, env });
  const { config } = loadConfigFile(undefined, cwd, { lenient: true });
  return {
    input: {
      settings,
      mcpServers: servers.map((s) => s.entry),
      envNames: Object.keys(env).filter((k) => env[k] !== undefined),
      envFiles,
      hook: { installed: hookWhere !== undefined, ...(hookWhere ? { where: hookWhere } : {}) },
      policies: {
        enforced: policy.lines.length,
        notUnderstood: policy.unparsed.length,
        files: policy.files.map((f) => f.display),
      },
      environments: {
        configured: Object.values(config.environments).reduce((n, l) => n + l.length, 0),
      },
      credentials: config.credentials,
    },
    specs: new Map(servers.map((s) => [s.entry, s.spec])),
    files,
  };
}

interface Opts {
  json?: boolean;
  connect?: boolean;
  timeout?: string;
}

export function registerPreflight(program: Command, ctx: Context): void {
  program
    .command("preflight")
    .description(
      "what an agent here can do before anything asks: permissions, MCP servers, tokens, saved secrets (reads only)",
    )
    .argument("[dir]", "project folder", ".")
    .option("--json", "machine-readable output")
    .option(
      "--connect",
      "also start each MCP server and check its tools' descriptions (runs the servers' code)",
    )
    .option("--timeout <seconds>", "with --connect: how long to wait for each server", "15")
    .action(async (dir: string, opts: Opts) => {
      const cwd = resolve(ctx.io.cwd, dir);
      if (!existsSync(cwd) || !statSync(cwd).isDirectory())
        throw new CliError(`${dir} is not a folder.`);
      const env = ctx.io.env ?? process.env;
      const { input, specs, files } = gatherPreflight(cwd, env);
      if (opts.connect) {
        const timeoutMs = Math.max(1, Number(opts.timeout) || 15) * 1000;
        await Promise.all(
          input.mcpServers.map(async (s) => {
            try {
              s.tools = await listMcpTools(specs.get(s)!, { env, timeoutMs });
            } catch (err) {
              const message = (err as Error).message.split("\n")[0]!.trim().replace(/:$/, "");
              s.connectError =
                s.transport !== "stdio" &&
                /POSTing|40[13]|unauthori[sz]ed|invalid_token/i.test(message)
                  ? "it needs a sign-in, which only Claude Code holds"
                  : message.slice(0, 120) || "it closed without answering";
            }
          }),
        );
        input.connected = true;
      }
      const report = preflight(input);
      report.files = files;
      if (opts.json) ctx.io.stdout(JSON.stringify(report, null, 2) + "\n");
      else ctx.io.stdout(renderPreflight(report, ctx, !!opts.connect));
      if (report.findings.some((f) => f.severity === "high")) ctx.setExitCode(1);
    });
}

function renderPreflight(report: PreflightReport, { c }: Context, connected: boolean): string {
  const mark = (f: PreflightFinding) =>
    f.severity === "high" ? c.red("✗") : f.severity === "medium" ? c.yellow("!") : c.dim("·");
  const lines = [c.bold(report.summary), ""];
  for (const f of report.findings) {
    lines.push(`${mark(f)} ${f.message}`);
    const sub = [f.where, f.fix ? `fix: ${f.fix}` : undefined].filter(Boolean).join(" · ");
    if (sub) lines.push(c.dim(`  ${sub}`));
  }
  if (report.servers.length) {
    lines.push("", c.bold(`MCP servers (${report.servers.length})`));
    for (const s of report.servers) {
      const what = s.transport === "stdio" ? s.command : `${s.transport} ${s.host ?? ""}`.trim();
      const tools = s.connectError
        ? c.yellow(`couldn't list tools: ${s.connectError}`)
        : s.tools
          ? `${s.tools.length} tool${s.tools.length === 1 ? "" : "s"}`
          : "";
      lines.push(
        `  ${s.name}  ${c.dim(`${s.scope} · ${s.source} · ${what ?? ""}`)}${tools ? `  ${tools}` : ""}`,
      );
    }
    if (!connected)
      lines.push(
        c.dim(
          "  Tool descriptions weren't checked: --connect starts each server (it runs their code).",
        ),
      );
  }
  lines.push(
    "",
    c.dim(
      `Read ${report.files.length ? report.files.join(", ") : "no settings files"}. Names and rule numbers only; no secret's value is shown.`,
    ),
  );
  return lines.join("\n") + "\n";
}
