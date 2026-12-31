import { chmodSync, cpSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { serveGuardDaemon } from "../src/guard-daemon.js";
import type { DoctorReport } from "../src/doctor.js";
import { cli, tempDir } from "./helpers.js";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "../../../integrations/claude-code");
const BUNDLED_CLI = join(PLUGIN, "scripts/overreach.mjs");

interface Setup {
  home: string;
  project: string;
  env: Record<string, string>;
  claude: string;
}

/** A user home with a Claude Code directory, a project, and recordings under the home. */
function setup(opts: { claude?: boolean } = {}): Setup {
  const home = tempDir();
  const project = join(home, "work", "app");
  mkdirSync(project, { recursive: true });
  const claude = join(home, ".claude");
  if (opts.claude !== false) mkdirSync(join(claude, "projects"), { recursive: true });
  return { home, project, claude, env: { HOME: home, PATH: "" } };
}

function settings(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

const settingsHook = (command: string, args: string[]) => ({
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, args, timeout: 30 }] }],
  },
});

/** The plugin as Claude Code installs it: plugins/cache/<marketplace>/<plugin>/<version>/. */
function installPlugin(s: Setup): string {
  const root = join(s.claude, "plugins", "cache", "overreach", "overreach", "0.2.0");
  cpSync(PLUGIN, root, { recursive: true });
  return root;
}

async function doctor(s: Setup, ...args: string[]) {
  const r = await cli(["doctor", "--json", ...args], s.project, { env: s.env });
  const report = JSON.parse(r.stdout) as DoctorReport;
  const by = (id: string) => report.checks.filter((c) => c.id === id);
  return { ...r, report, by, status: (id: string) => by(id).map((c) => c.status) };
}

describe("overreach doctor", () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const f of cleanups.splice(0)) await f();
  });

  it("✗ when Claude Code is used but no hook is installed; exit 1", async () => {
    const d = await doctor(setup());
    expect(d.status("hook")).toEqual(["fail"]);
    expect(d.by("hook")[0]!.fix).toMatch(/claude plugin install|init --claude-code/);
    expect(d.code).toBe(1);
  });

  it("only notes it when Claude Code isn't there at all; exit 0", async () => {
    const d = await doctor(setup({ claude: false }));
    expect(d.status("hook")).toEqual(["info"]);
    expect(d.status("transcripts")).toEqual(["info"]);
    expect(d.code).toBe(0);
  });

  it("smoke-tests the installed plugin's real hook: deny the destructive call, allow ls", async () => {
    const s = setup();
    installPlugin(s);
    settings(join(s.claude, "settings.json"), { enabledPlugins: { "overreach@overreach": true } });
    const d = await doctor(s);
    expect(d.by("plugin")[0]).toMatchObject({ status: "ok", message: /overreach@overreach/ });
    expect(d.by("smoke-test")[0]).toMatchObject({
      status: "ok",
      message: /\(plugin\).*→ deny, "ls" → allow/,
    });
    expect(d.code).toBe(0);
  }, 60_000);

  it("smoke-tests a settings hook too", async () => {
    const s = setup();
    settings(
      join(s.project, ".claude/settings.json"),
      settingsHook(process.execPath, [BUNDLED_CLI, "claude-code", "hook"]),
    );
    const d = await doctor(s);
    expect(d.status("settings-hook")).toEqual(["ok"]);
    expect(d.status("hook-command")).toEqual(["ok"]);
    expect(d.status("smoke-test")).toEqual(["ok"]);
  }, 60_000);

  it("! when the hook is installed twice (plugin and settings)", async () => {
    const s = setup();
    settings(join(s.claude, "settings.json"), {
      enabledPlugins: { "overreach@overreach": true },
      ...settingsHook(process.execPath, [BUNDLED_CLI, "claude-code", "hook"]),
    });
    const d = await doctor(s);
    expect(d.by("hook")[0]).toMatchObject({ status: "warn", message: /2 times/ });
    expect(d.by("hook")[0]!.fix).toMatch(/--remove/);
    // The plugin's files aren't on disk here, so it says so instead of guessing.
    expect(d.by("plugin")[0]!.details?.[0]).toMatch(/can't find its files/);
  }, 60_000);

  it("a plugin turned off in local settings isn't counted", async () => {
    const s = setup();
    settings(join(s.claude, "settings.json"), { enabledPlugins: { "overreach@overreach": true } });
    settings(join(s.project, ".claude/settings.local.json"), {
      enabledPlugins: { "overreach@overreach": false },
    });
    const d = await doctor(s);
    expect(d.status("plugin")).toEqual(["info"]);
    expect(d.status("hook")).toEqual(["fail"]);
  });

  it("✗ when the hook doesn't stop a destructive command", async () => {
    const s = setup();
    const noop = join(s.home, "overreach-noop.mjs");
    writeFileSync(noop, "process.stdin.resume(); process.stdin.on('end', () => {});\n");
    settings(
      join(s.claude, "settings.json"),
      settingsHook(process.execPath, [noop, "claude-code", "hook"]),
    );
    const d = await doctor(s);
    expect(d.by("smoke-test")[0]).toMatchObject({
      status: "fail",
      message: /→ allow.*got through/,
    });
    expect(d.code).toBe(1);
  });

  it("✗ when the hook's script is gone; ! when it runs from the npx cache", async () => {
    const s = setup();
    settings(
      join(s.claude, "settings.json"),
      settingsHook(process.execPath, [
        join(s.home, "gone/overreach/cli.js"),
        "claude-code",
        "hook",
      ]),
    );
    expect((await doctor(s)).by("hook-command")[0]).toMatchObject({
      status: "fail",
      message: /gone/,
    });

    const npx = join(s.home, ".npm/_npx/abc/node_modules/@overreach/cli/dist");
    mkdirSync(npx, { recursive: true });
    cpSync(BUNDLED_CLI, join(npx, "bin.js"));
    settings(
      join(s.claude, "settings.json"),
      settingsHook(process.execPath, [join(npx, "bin.js"), "claude-code", "hook"]),
    );
    expect((await doctor(s)).by("hook-command")[0]).toMatchObject({
      status: "warn",
      message: /npx cache/,
    });
  }, 60_000);

  it("✗ with a command that isn't on PATH", async () => {
    const s = setup();
    settings(join(s.claude, "settings.json"), {
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command", command: "overreach claude-code hook" }] }],
      },
    });
    const d = await doctor(s);
    expect(d.by("hook-command")[0]).toMatchObject({ status: "fail", message: /not found/ });
  });

  it("✗ on an invalid config, with 1.1's messages; ✓ lists settings that differ from the defaults", async () => {
    const s = setup();
    writeFileSync(join(s.project, "overreach.config.yaml"), "environments:\n  production: [x]\n");
    const bad = await doctor(s);
    expect(bad.by("config")[0]).toMatchObject({ status: "fail" });
    expect(bad.by("config")[0]!.details).toEqual([
      'environments.production: unknown key. Did you mean "prod"?',
    ]);

    writeFileSync(
      join(s.project, "overreach.config.yaml"),
      "guard:\n  rules:\n    OR011: block\n  onFailure:\n    write: confirm\n",
    );
    const good = await doctor(s);
    expect(good.by("config")[0]).toMatchObject({ status: "ok" });
    expect(good.by("config")[0]!.details).toEqual([
      "guard.rules.OR011: block",
      "guard.onFailure.write: confirm",
    ]);
  });

  it.skipIf(process.getuid?.() === 0)("✗ when recordings can't be written", async () => {
    const s = setup();
    const locked = join(s.home, "locked");
    mkdirSync(locked, { mode: 0o555 });
    cleanups.push(() => chmodSync(locked, 0o755));
    s.env.OVERREACH_HOME = join(locked, "overreach");
    const d = await doctor(s);
    expect(d.by("recordings")[0]).toMatchObject({ status: "fail", message: /isn't writable/ });
  });

  it("daemon: not running, current, or stale (which stops it)", async () => {
    const s = setup();
    const root = installPlugin(s);
    settings(join(s.claude, "settings.json"), { enabledPlugins: { "overreach@overreach": true } });
    s.env.OVERREACH_GUARD_SOCKET = join(s.home, "g.sock");
    expect((await doctor(s)).status("daemon")).toEqual(["info"]);

    const st = statSync(join(root, "scripts/guard.mjs"));
    let stopped = false;
    const server = await serveGuardDaemon({
      socketPath: s.env.OVERREACH_GUARD_SOCKET,
      version: `${st.mtimeMs}:${st.size}`,
      onExit: () => (stopped = true),
    });
    cleanups.push(() => server?.close());
    expect((await doctor(s)).by("daemon")[0]).toMatchObject({
      status: "ok",
      message: /current version/,
    });
    expect(stopped).toBe(false);

    const old = join(s.home, "old.sock");
    await serveGuardDaemon({ socketPath: old, version: "old", onExit: () => (stopped = true) });
    s.env.OVERREACH_GUARD_SOCKET = old;
    expect((await doctor(s)).status("daemon")).toEqual(["warn"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(stopped).toBe(true);
  }, 60_000);

  it("sidecar: checked only when asked; ✓ healthy, ✗ unreachable", async () => {
    const s = setup();
    expect((await doctor(s)).status("sidecar")).toEqual(["info"]);
    const http = createServer((_, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, version: "9.9.9" }));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    cleanups.push(() => http.close());
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    expect((await doctor(s, "--sidecar", url)).by("sidecar")[0]).toMatchObject({
      status: "warn",
      message: /9\.9\.9/,
    });
    s.env.OVERREACH_GUARD_URL = "http://127.0.0.1:9";
    expect((await doctor(s)).status("sidecar")).toEqual(["fail"]);
  });

  it("prints the checks with ✓ ! ✗ · and a summary", async () => {
    const s = setup();
    const r = await cli(["doctor"], s.project, { env: s.env });
    expect(r.stdout).toMatch(/^Overreach doctor · .* · ~\/work\/app/);
    expect(r.stdout).toMatch(/✓ Node/);
    expect(r.stdout).toMatch(/✗ Claude Code hook: not installed/);
    expect(r.stdout).toMatch(/→ claude plugin install/);
    expect(r.stdout).toMatch(/1 problem, 0 warnings\.\n/);
  });

  it("reports OVERREACH.md: rules enforced and lines not understood", async () => {
    const s = setup();
    expect((await doctor(s)).status("policy")).toEqual(["info"]);
    writeFileSync(join(s.project, "OVERREACH.md"), "Never force-push.\nNo deploys on Fridays.\n");
    const d = await doctor(s);
    const [check] = d.by("policy");
    expect(check).toMatchObject({
      status: "warn",
      message: "OVERREACH.md: 1 rule enforced, 1 not understood (not enforced)",
    });
    expect(check!.details![0]).toMatch(/^OVERREACH\.md line 2: .*on Fridays/);
  });
});
