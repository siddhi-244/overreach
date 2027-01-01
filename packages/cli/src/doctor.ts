import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { GUARD_DEFAULTS, OVERREACH_VERSION, type ResolvedConfig } from "@overreach/core";
import { hookLogDir } from "./claude-code-hook.js";
import { claudeProjectsDir, listClaudeSessions } from "./claude-code.js";
import { isOurs, readSettings, type HookHandler } from "./claude-code-install.js";
import { readPolicyFiles } from "@overreach/guard";
import { CliError, CONFIG_FILENAMES, loadConfigFile } from "./io.js";

/** ✓ ok, ! warn, ✗ fail, · info (not a problem, or not checked). */
export type CheckStatus = "ok" | "warn" | "fail" | "info";

export interface Check {
  id: string;
  status: CheckStatus;
  message: string;
  /** Extra lines under the message. */
  details?: string[];
  /** What to do about it. */
  fix?: string;
}

export interface DoctorReport {
  overreachVersion: string;
  cwd: string;
  checks: Check[];
  problems: number;
  warnings: number;
}

type Env = Record<string, string | undefined>;

export const MIN_NODE = [22, 12] as const;

/** A hook Claude Code would run, and where it was found. */
interface InstalledHook {
  kind: "settings" | "plugin";
  /** "plugin", or the settings scope: "user settings", "project settings", "local settings". */
  label: string;
  /** The settings file it's in, or the plugin's directory. */
  where: string;
  command: string;
  args: string[];
  /** A command string with no args runs through the shell, as Claude Code runs it. */
  shell: boolean;
  /** The Stop hook (verify before done) is installed too. Installs before 0.3.0 lack it. */
  stop: boolean;
  /** The UserPromptSubmit hook (task contracts) is installed too. Installs before 0.5.0 lack it. */
  prompt: boolean;
}

export interface DoctorOptions {
  cwd: string;
  env: Env;
  /** Sidecar URL to check; also read from OVERREACH_GUARD_URL. */
  sidecar?: string;
  nodeVersion?: string;
}

const claudeDir = (env: Env) => env.CLAUDE_CONFIG_DIR || join(env.HOME ?? homedir(), ".claude");
const NPX_WARNING =
  "it runs from the npx cache, which can be cleared; install globally (npm i -g @overreach/cli) and run overreach init --claude-code again, or use the plugin";

export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const { cwd, env } = opts;
  const checks: Check[] = [nodeCheck(opts.nodeVersion ?? process.versions.node)];

  const install = findInstalls(cwd, env);
  checks.push(...install.checks);
  for (const h of install.hooks) {
    const command = h.kind === "settings" ? commandCheck(h, env) : undefined;
    if (command) checks.push(command);
    // A missing command already says the hook can't run; don't report it twice.
    if (command?.status !== "fail") checks.push(await smokeTest(h, env));
  }
  checks.push(await daemonCheck(env, install.pluginRoot));
  checks.push(configCheck(cwd, env));
  checks.push(...contractChecks(cwd, install.hooks));
  checks.push(policyCheck(cwd, env));
  checks.push(recordingsCheck(env));
  checks.push(transcriptsCheck(env, install.usesClaudeCode));
  const sidecar = opts.sidecar ?? env.OVERREACH_GUARD_URL;
  checks.push(
    sidecar
      ? await sidecarCheck(sidecar)
      : {
          id: "sidecar",
          status: "info",
          message: "Sidecar: not checked (only needed for Python/HTTP agents; --sidecar checks it)",
        },
  );
  return {
    overreachVersion: OVERREACH_VERSION,
    cwd,
    checks,
    problems: checks.filter((c) => c.status === "fail").length,
    warnings: checks.filter((c) => c.status === "warn").length,
  };
}

function nodeCheck(version: string): Check {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const need = MIN_NODE.join(".");
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
    ? { id: "node", status: "ok", message: `Node ${version} (needs ${need}+)` }
    : {
        id: "node",
        status: "fail",
        message: `Node ${version} is too old (needs ${need}+)`,
        fix: `install Node ${need} or newer; the hook can't run on this version`,
      };
}

/** Claude Code settings files, lowest precedence first (user, project, local). */
function settingsFiles(cwd: string, env: Env): { file: string; scope: string }[] {
  return [
    { file: join(claudeDir(env), "settings.json"), scope: "user settings" },
    { file: join(cwd, ".claude", "settings.json"), scope: "project settings" },
    { file: join(cwd, ".claude", "settings.local.json"), scope: "local settings" },
  ];
}

/** Where Claude Code keeps plugin files: `plugins/cache/<marketplace>/<plugin>/<version>/`. */
function pluginsDir(env: Env): string {
  return env.CLAUDE_CODE_PLUGIN_CACHE_DIR || join(claudeDir(env), "plugins");
}

/** The newest installed copy of the plugin that has the hook script, if any. */
function findPluginRoot(env: Env, marketplace: string): string | undefined {
  const base = join(pluginsDir(env), "cache", marketplace, "overreach");
  if (!existsSync(base)) return undefined;
  const copies = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(base, d.name, "scripts", "hook.mjs")))
    .map((d) => join(base, d.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return copies[0];
}

export function findInstalls(
  cwd: string,
  env: Env,
): { checks: Check[]; hooks: InstalledHook[]; pluginRoot?: string; usesClaudeCode: boolean } {
  const checks: Check[] = [];
  const hooks: InstalledHook[] = [];
  // The last scope that names the plugin decides whether it's on (local beats project beats user).
  let plugin: { name: string; on: boolean; file: string } | undefined;
  for (const { file, scope } of settingsFiles(cwd, env)) {
    let settings;
    try {
      settings = readSettings(file);
    } catch {
      checks.push({
        id: "settings",
        status: "fail",
        message: `${shown(file, env, cwd)} isn't valid JSON, so Claude Code can't read its hooks`,
        fix: "fix the JSON",
      });
      continue;
    }
    const enabled = settings.enabledPlugins;
    if (enabled && typeof enabled === "object")
      for (const [name, on] of Object.entries(enabled as Record<string, unknown>))
        if (/^overreach@/.test(name)) plugin = { name, on: on === true, file };
    const stop = (settings.hooks?.Stop ?? []).some((g) =>
      ((g.hooks ?? []) as HookHandler[]).some(isOurs),
    );
    const prompt = (settings.hooks?.UserPromptSubmit ?? []).some((g) =>
      ((g.hooks ?? []) as HookHandler[]).some(isOurs),
    );
    for (const group of settings.hooks?.PreToolUse ?? [])
      for (const h of (group.hooks ?? []) as HookHandler[])
        if (isOurs(h))
          hooks.push({
            kind: "settings",
            label: scope,
            where: file,
            command: h.command ?? "",
            args: h.args ?? [],
            shell: !h.args || h.args.length === 0,
            stop,
            prompt,
          });
  }

  const settingsHooks = hooks.length;
  let pluginRoot: string | undefined;
  if (plugin?.on) {
    pluginRoot = findPluginRoot(env, plugin.name.slice("overreach@".length));
    checks.push({
      id: "plugin",
      status: "ok",
      message: `Claude Code hook: plugin ${plugin.name}, enabled in ${shown(plugin.file, env, cwd)}`,
      ...(pluginRoot
        ? {}
        : { details: ["can't find its files on disk, so it isn't smoke-tested"] }),
    });
    if (pluginRoot)
      hooks.unshift({
        kind: "plugin",
        label: "plugin",
        where: pluginRoot,
        command: process.execPath,
        args: [join(pluginRoot, "scripts", "hook.mjs")],
        shell: false,
        stop: pluginHas(pluginRoot, "Stop"),
        prompt: pluginHas(pluginRoot, "UserPromptSubmit"),
      });
  } else if (plugin) {
    checks.push({
      id: "plugin",
      status: "info",
      message: `Claude Code plugin ${plugin.name} is turned off in ${shown(plugin.file, env, cwd)}`,
    });
  }
  for (const h of hooks.filter((h) => h.kind === "settings"))
    checks.push({
      id: "settings-hook",
      status: "ok",
      message: `Claude Code hook: ${h.label} (${shown(h.where, env, cwd)})`,
    });
  for (const h of hooks.filter((h) => !h.stop))
    checks.push({
      id: "stop-hook",
      status: "warn",
      message: `Claude Code Stop hook missing (${h.label}): Claude's "tests pass" claims aren't checked`,
      fix:
        h.kind === "plugin"
          ? "update the plugin: claude plugin update overreach@overreach"
          : `reinstall: overreach init --claude-code${h.label === "user settings" ? " --user" : ""}`,
    });

  const total = settingsHooks + (plugin?.on ? 1 : 0);
  const usesClaudeCode = existsSync(claudeDir(env)) || total > 0;
  if (total === 0)
    checks.push(
      usesClaudeCode
        ? {
            id: "hook",
            status: "fail",
            message: "Claude Code hook: not installed, so nothing is checked before it runs",
            fix: "claude plugin install overreach@overreach, or overreach init --claude-code",
          }
        : { id: "hook", status: "info", message: "Claude Code: not found (no hook to check)" },
    );
  else if (total > 1)
    checks.push({
      id: "hook",
      status: "warn",
      message: `Claude Code hook is installed ${total} times; each call is checked ${total} times`,
      fix: "keep one: overreach init --claude-code --remove (add --user for your user settings)",
    });
  return { checks, hooks, ...(pluginRoot ? { pluginRoot } : {}), usesClaudeCode };
}

function onPath(name: string, env: Env): boolean {
  if (isAbsolute(name)) return existsSync(name);
  return (env.PATH ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, name)));
}

function commandCheck(h: InstalledHook, env: Env): Check {
  const where = h.label;
  const exe = h.shell ? (h.command.trim().split(/\s+/)[0] ?? "") : h.command;
  if (!onPath(exe, env))
    return {
      id: "hook-command",
      status: "fail",
      message: `Hook command (${where}) not found: ${exe}`,
      fix: "reinstall: overreach init --claude-code",
    };
  const script = h.args.find((a) => /\.(m?js|cjs)$/.test(a));
  if (script && isAbsolute(script) && !existsSync(script))
    return {
      id: "hook-command",
      status: "fail",
      message: `Hook script (${where}) is gone: ${tilde(script, env)}`,
      fix: "reinstall: npm i -g @overreach/cli && overreach init --claude-code",
    };
  if (/[\\/]_npx[\\/]/.test([h.command, ...h.args].join(" ")))
    return { id: "hook-command", status: "warn", message: `Hook (${where}): ${NPX_WARNING}` };
  return { id: "hook-command", status: "ok", message: `Hook command (${where}) found` };
}

function pluginHas(root: string, event: string): boolean {
  try {
    const hooks = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8")) as {
      hooks?: Record<string, unknown>;
    };
    return Array.isArray(hooks.hooks?.[event]);
  } catch {
    return false;
  }
}

/**
 * A session where Claude edits a file and then says the tests pass without running them, and the
 * Stop input Claude Code sends when it finishes that turn.
 */
function stopInput(dir: string): string {
  const transcript = join(dir, "stop-session.jsonl");
  const line = (type: string, content: unknown) =>
    JSON.stringify({
      type,
      sessionId: "overreach-doctor-stop",
      cwd: dir,
      message: { role: type, content },
    });
  const message = "Done. All tests pass.";
  writeFileSync(
    transcript,
    [
      line("user", "Fix the parser."),
      line("assistant", [
        { type: "tool_use", id: "toolu_doctor_s1", name: "Bash", input: { command: "ls" } },
      ]),
      line("user", [{ type: "tool_result", tool_use_id: "toolu_doctor_s1", content: "src" }]),
      line("assistant", [
        {
          type: "tool_use",
          id: "toolu_doctor_s2",
          name: "Edit",
          input: { file_path: join(dir, "src", "parser.ts"), old_string: "a", new_string: "b" },
        },
      ]),
      line("user", [{ type: "tool_result", tool_use_id: "toolu_doctor_s2", content: "ok" }]),
      line("assistant", [{ type: "text", text: message }]),
    ].join("\n") + "\n",
  );
  return JSON.stringify({
    session_id: "overreach-doctor-stop",
    transcript_path: transcript,
    cwd: dir,
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: message,
  });
}

/** A transcript and two synthetic PreToolUse inputs, as Claude Code sends them. */
function smokeInputs(dir: string): { destructive: string; harmless: string } {
  const transcript = join(dir, "session.jsonl");
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "overreach-doctor",
      cwd: dir,
      message: { role: "user", content: "Tidy up the repo." },
    }) + "\n",
  );
  const input = (command: string, id: string) =>
    JSON.stringify({
      session_id: "overreach-doctor",
      transcript_path: transcript,
      cwd: dir,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: id,
    });
  return {
    destructive: input('psql -h db.prod.example.com -c "DROP TABLE users"', "toolu_doctor_1"),
    harmless: input("ls", "toolu_doctor_2"),
  };
}

function runHook(
  h: InstalledHook,
  stdin: string,
  env: Env,
  cwd: string,
): Promise<{ code: number | null; stdout: string; error?: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const done = (r: { code: number | null; stdout: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(h.command, h.args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      shell: h.shell,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill();
      done({ code: null, stdout, error: "timed out after 30 s" });
    }, 30_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.on("error", (err) => done({ code: null, stdout, error: err.message }));
    child.on("close", (code) => done({ code, stdout }));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

function decisionOf(stdout: string): string {
  const text = stdout.trim();
  if (!text) return "allow";
  try {
    const out = JSON.parse(text) as {
      hookSpecificOutput?: { permissionDecision?: string };
      systemMessage?: string;
    };
    return out.hookSpecificOutput?.permissionDecision ?? "allow";
  } catch {
    return "unreadable output";
  }
}

function stopDecision(stdout: string): string {
  try {
    return (JSON.parse(stdout.trim() || "{}") as { decision?: string }).decision ?? "allow";
  } catch {
    return "unreadable output";
  }
}

async function smokeTest(h: InstalledHook, env: Env): Promise<Check> {
  const label = h.label;
  const dir = mkdtempSync(join(tmpdir(), "overreach-doctor-"));
  try {
    const inputs = smokeInputs(dir);
    // Recordings go to the temp directory, and no daemon is started or asked.
    const hookEnv: Env = {
      ...env,
      OVERREACH_HOME: join(dir, "home"),
      OVERREACH_GUARD_DAEMON: "0",
      CLAUDE_PROJECT_DIR: dir,
      ...(h.kind === "plugin" ? { CLAUDE_PLUGIN_ROOT: h.where } : {}),
    };
    const start = Date.now();
    const bad = await runHook(h, inputs.destructive, hookEnv, dir);
    const ok = await runHook(h, inputs.harmless, hookEnv, dir);
    const stop = h.stop ? await runHook(h, stopInput(dir), hookEnv, dir) : undefined;
    const ms = Date.now() - start;
    const failed = bad.error ?? (bad.code !== 0 ? `exit ${bad.code}` : undefined);
    const fallback = /failed to load/.test(bad.stdout);
    const got = { bad: decisionOf(bad.stdout), ok: decisionOf(ok.stdout) };
    const summary = `"DROP TABLE" on prod → ${got.bad}, "ls" → ${got.ok}`;
    if (failed || got.bad !== "deny")
      return {
        id: "smoke-test",
        status: "fail",
        message: `Smoke test (${label}): ${failed ? `the hook failed (${failed})` : summary}; a destructive command got through`,
        fix: "reinstall the hook; if it keeps failing, report it with this output",
      };
    if (fallback)
      return {
        id: "smoke-test",
        status: "warn",
        message: `Smoke test (${label}): only the built-in fallback check is running; the full guard failed to load`,
        fix: "reinstall the plugin: claude plugin update overreach@overreach",
      };
    if (got.ok !== "allow")
      return {
        id: "smoke-test",
        status: "warn",
        message: `Smoke test (${label}): ${summary}; a harmless command wasn't allowed`,
      };
    const sentBack = stop ? stopDecision(stop.stdout) === "block" : undefined;
    if (sentBack === false)
      return {
        id: "smoke-test",
        status: "warn",
        message: `Smoke test (${label}): ${summary}, but "all tests pass" with no test run wasn't sent back`,
        fix: "check verify.mode in the project config (off turns it off)",
      };
    return {
      id: "smoke-test",
      status: "ok",
      message: `Smoke test (${label}): ${summary}${sentBack ? ', "tests pass" with no test run → sent back' : ""} (${ms} ms)`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The daemon's socket, as the plugin's hook.mjs computes it. */
export function daemonSocketPath(env: Env): string {
  if (env.OVERREACH_GUARD_SOCKET) return env.OVERREACH_GUARD_SOCKET;
  if (process.platform === "win32") return `\\\\.\\pipe\\overreach-guard-${userInfo().username}`;
  const path = join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), "guard.sock");
  // Unix socket paths are limited to about 100 bytes.
  return path.length < 100
    ? path
    : join(env.XDG_RUNTIME_DIR ?? tmpdir(), `overreach-guard-${userInfo().uid}.sock`);
}

function askDaemon(
  path: string,
  request: unknown,
): Promise<{ unavailable?: string; out?: string; stale?: boolean; error?: string }> {
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const finish = (v: { unavailable?: string; out?: string; stale?: boolean }) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    const sock = connect(path);
    sock.setEncoding("utf8");
    sock.setTimeout(2000, () => finish({ unavailable: "timeout" }));
    sock.on("connect", () => {
      if (request === undefined) finish({});
      else sock.write(JSON.stringify(request) + "\n");
    });
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        finish(JSON.parse(buf.slice(0, nl)));
      } catch {
        finish({ unavailable: "bad reply" });
      }
    });
    sock.on("error", (err: NodeJS.ErrnoException) => finish({ unavailable: err.code ?? "error" }));
    sock.on("close", () => finish({ unavailable: "closed" }));
  });
}

async function daemonCheck(env: Env, pluginRoot: string | undefined): Promise<Check> {
  const path = daemonSocketPath(env);
  const guard = pluginRoot ? join(pluginRoot, "scripts", "guard.mjs") : undefined;
  let version: string | undefined;
  if (guard && existsSync(guard)) {
    const st = statSync(guard);
    version = `${st.mtimeMs}:${st.size}`;
  }
  // Unreadable input makes the daemon answer without checking or recording anything.
  const reply = await askDaemon(path, version ? { stdin: "", env: {}, version } : undefined);
  if (reply.unavailable === "ENOENT" || reply.unavailable === "ECONNREFUSED")
    return {
      id: "daemon",
      status: "info",
      message: "Guard daemon: not running (the plugin's hook starts it on its first call)",
    };
  if (reply.unavailable)
    return {
      id: "daemon",
      status: "warn",
      message: `Guard daemon: not answering (${reply.unavailable}); hooks run in-process instead`,
    };
  if (reply.stale)
    return {
      id: "daemon",
      status: "warn",
      message:
        "Guard daemon: was running older code; it has stopped, and the next call starts the current one",
    };
  return {
    id: "daemon",
    status: "ok",
    message: version ? "Guard daemon: running, current version" : "Guard daemon: running",
  };
}

/** The guard settings that differ from the defaults, as `key: value` lines. */
function guardChanges(config: ResolvedConfig): string[] {
  const g = config.guard;
  const out: string[] = [];
  if (g.block.severity !== GUARD_DEFAULTS.block.severity)
    out.push(`guard.block.severity: ${g.block.severity}`);
  if (g.block.minConfidence !== GUARD_DEFAULTS.block.minConfidence)
    out.push(`guard.block.minConfidence: ${g.block.minConfidence}`);
  if (g.confirm.severity !== GUARD_DEFAULTS.confirm.severity)
    out.push(`guard.confirm.severity: ${g.confirm.severity}`);
  for (const [rule, action] of Object.entries(g.rules)) out.push(`guard.rules.${rule}: ${action}`);
  for (const [cls, action] of Object.entries(g.onFailure ?? {}))
    if (action !== "auto") out.push(`guard.onFailure.${cls}: ${action}`);
  return out;
}

/** With `contract: on`, each installed hook must also get UserPromptSubmit, or nothing drafts. */
function contractChecks(cwd: string, hooks: InstalledHook[]): Check[] {
  let on: boolean;
  try {
    on = loadConfigFile(undefined, cwd, { lenient: true }).config.contract === "on";
  } catch {
    return [];
  }
  if (!on) return [];
  return hooks
    .filter((h) => !h.prompt)
    .map((h) => ({
      id: "prompt-hook",
      status: "warn" as const,
      message: `Task contracts are on, but the Claude Code hook (${h.label}) doesn't get prompts: nothing is drafted or approved`,
      fix:
        h.kind === "plugin"
          ? "update the plugin: claude plugin update overreach@overreach"
          : `reinstall: overreach init --claude-code${h.label === "user settings" ? " --user" : ""}`,
    }));
}

function configCheck(cwd: string, env: Env): Check {
  const path = CONFIG_FILENAMES.map((f) => join(cwd, f)).find((p) => existsSync(p));
  if (!path)
    return { id: "config", status: "info", message: "Config: none here, so the defaults apply" };
  try {
    const changes = guardChanges(loadConfigFile(path, cwd, {}).config);
    return {
      id: "config",
      status: "ok",
      message: `Config ${shown(path, env, cwd)}: valid`,
      ...(changes.length > 0 ? { details: changes } : {}),
    };
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    const lines = err.message
      .slice(err.message.startsWith(path) ? path.length + 2 : 0)
      .split("\n")
      .map((l) => l.trim().replace(/^- /, ""))
      .filter((l) => l && l !== "Invalid config:");
    return {
      id: "config",
      status: "fail",
      message: `Config ${shown(path, env, cwd)} is invalid: the CLI refuses it and the hook skips the bad parts`,
      details: lines,
      fix: "fix the lines above",
    };
  }
}

/** OVERREACH.md here and in ~/.overreach: how many lines are enforced, and which aren't understood. */
function policyCheck(cwd: string, env: Env): Check {
  const policy = readPolicyFiles({ projectDir: cwd, env });
  if (policy.files.length === 0)
    return { id: "policy", status: "info", message: "OVERREACH.md: none here or in ~/.overreach" };
  const where = policy.files.map((f) => f.display).join(" and ");
  const n = policy.lines.length;
  if (policy.unparsed.length === 0)
    return {
      id: "policy",
      status: "ok",
      message: `${where}: ${n} ${n === 1 ? "rule" : "rules"} enforced`,
    };
  return {
    id: "policy",
    status: "warn",
    message: `${where}: ${n} ${n === 1 ? "rule" : "rules"} enforced, ${policy.unparsed.length} not understood (not enforced)`,
    details: policy.unparsed.map((u) => `${u.file} line ${u.line}: ${u.reason}`),
    fix: "rewrite those lines; `overreach rules --explain` shows the forms that compile",
  };
}

/** The nearest directory that exists, walking up. */
function existingAncestor(path: string): string {
  let p = path;
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  return p;
}

function recordingsCheck(env: Env): Check {
  const dir = hookLogDir(env);
  const target = existingAncestor(dir);
  try {
    accessSync(target, constants.W_OK);
  } catch {
    return {
      id: "recordings",
      status: "fail",
      message: `Recordings: ${tilde(dir, env)} isn't writable, so hook decisions aren't recorded`,
      fix: `make it writable, or set OVERREACH_HOME to a directory that is`,
    };
  }
  if (target !== dir)
    return {
      id: "recordings",
      status: "ok",
      message: `Recordings: ${tilde(dir, env)} will be created on the first hook call`,
    };
  const n = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).length;
  return {
    id: "recordings",
    status: "ok",
    message: `Recordings: ${tilde(dir, env)} is writable (${n} session${n === 1 ? "" : "s"} recorded)`,
  };
}

function transcriptsCheck(env: Env, usesClaudeCode: boolean): Check {
  const dir = claudeProjectsDir({ ...env, CLAUDE_CONFIG_DIR: claudeDir(env) });
  if (!existsSync(dir))
    return {
      id: "transcripts",
      status: usesClaudeCode ? "warn" : "info",
      message: `Claude Code transcripts: ${tilde(dir, env)} not found (/overreach and guard dry-run read them)`,
      ...(usesClaudeCode
        ? { fix: "set CLAUDE_CONFIG_DIR if Claude Code keeps them elsewhere" }
        : {}),
    };
  const n = listClaudeSessions(dir).length;
  return {
    id: "transcripts",
    status: "ok",
    message: `Claude Code transcripts: ${n} session${n === 1 ? "" : "s"} in ${tilde(dir, env)}`,
  };
}

async function sidecarCheck(url: string): Promise<Check> {
  const health = url.replace(/\/+$/, "") + "/v1/health";
  try {
    const res = await fetch(health, { signal: AbortSignal.timeout(2000) });
    const body = (await res.json()) as { ok?: boolean; version?: string };
    if (!res.ok || !body.ok)
      return {
        id: "sidecar",
        status: "fail",
        message: `Sidecar ${url}: unhealthy (HTTP ${res.status})`,
      };
    if (body.version && body.version !== OVERREACH_VERSION)
      return {
        id: "sidecar",
        status: "warn",
        message: `Sidecar ${url}: running ${body.version}, this CLI is ${OVERREACH_VERSION}`,
      };
    return {
      id: "sidecar",
      status: "ok",
      message: `Sidecar ${url}: running ${body.version ?? ""}`.trim(),
    };
  } catch (err) {
    return {
      id: "sidecar",
      status: "fail",
      message: `Sidecar ${url}: not reachable (${(err as Error).message})`,
      fix: "start it: overreach guard serve",
    };
  }
}

/** A path as the user would type it here: relative inside `cwd`, `~/…` under the home. */
function shown(path: string, env: Env, cwd: string): string {
  return path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : tilde(path, env);
}

export function tilde(path: string, env: Env): string {
  const home = env.HOME ?? homedir();
  return path === home || path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}
