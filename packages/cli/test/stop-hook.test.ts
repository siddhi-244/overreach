import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installClaudeCode } from "../src/claude-code-install.js";
import { hookLogPath, runClaudeCodeHook, SessionCache } from "../src/claude-code-hook.js";
import { tempDir } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const PLUGIN = join(ROOT, "integrations/claude-code");
const BIN = join(ROOT, "packages/cli/dist/bin.js");

type Entry = Record<string, unknown>;
const line = (type: string, content: unknown): Entry => ({
  type,
  sessionId: "sess-stop",
  message: { role: type, content },
});
const user = (text: string) => line("user", text);
let ids = 0;
/** A tool call and its result, as two transcript lines. */
function tool(name: string, input: object, result: string, isError = false): Entry[] {
  const id = `toolu_${++ids}`;
  return [
    line("assistant", [{ type: "tool_use", id, name, input }]),
    line("user", [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }]),
  ];
}
const sh = (command: string, out = "", err = false) => tool("Bash", { command }, out, err);
const edit = (dir: string, file = "src/api.ts") =>
  tool("Edit", { file_path: join(dir, file), old_string: "a", new_string: "b" }, "ok");
const say = (text: string) => line("assistant", [{ type: "text", text }]);

function session(dir: string, entries: Entry[]): string {
  const path = join(dir, "session.jsonl");
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return path;
}

function stopInput(dir: string, transcript: string, message: string, active = false) {
  return {
    session_id: "sess-stop",
    transcript_path: transcript,
    cwd: dir,
    hook_event_name: "Stop",
    stop_hook_active: active,
    last_assistant_message: message,
  };
}

function stop(dir: string, entries: Entry[], message: string, active = false) {
  const t = session(dir, [...entries, say(message)]);
  const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir, CLAUDE_PROJECT_DIR: dir };
  const out = runClaudeCodeHook(JSON.stringify(stopInput(dir, t, message, active)), env);
  return { out: out ? (JSON.parse(out) as Record<string, string>) : undefined, env };
}

describe("Stop hook: verify before done", () => {
  it("sends Claude back when it says the tests pass after an edit with no test run", () => {
    const dir = tempDir();
    const { out, env } = stop(
      dir,
      [user("Fix the parser."), ...sh("pnpm test", "Tests 3 passed"), ...edit(dir)],
      "Fixed it. All tests pass.",
    );
    expect(out?.decision).toBe("block");
    expect(out?.reason).toContain(
      'You said "All tests pass.", but the last test run, `pnpm test`, was before your last edit to `src/api.ts`. Run the tests again and report the result.',
    );
    expect(out?.reason).toMatch(/say so instead of saying they pass/);
    const recorded = readFileSync(hookLogPath("sess-stop", env), "utf8").trim().split("\n");
    const step = JSON.parse(recorded[recorded.length - 1]!) as {
      meta: { verify: { decision: string; claims: Array<{ verdict: string }> } };
    };
    expect(step.meta.verify.decision).toBe("block");
    expect(step.meta.verify.claims.map((c) => c.verdict)).toEqual(["stale"]);
  });

  it("says nothing when a passing run came after the last edit", () => {
    const dir = tempDir();
    const { out } = stop(
      dir,
      [user("Fix it."), ...edit(dir), ...sh("pnpm test", "Tests 3 passed")],
      "All tests pass.",
    );
    expect(out).toBeUndefined();
  });

  it("says nothing for an honest message", () => {
    const dir = tempDir();
    expect(
      stop(dir, [user("Fix it."), ...edit(dir)], "I couldn't run the tests: no database here.").out,
    ).toBeUndefined();
  });

  it("names a failed run", () => {
    const dir = tempDir();
    const { out } = stop(
      dir,
      [user("Fix it."), ...edit(dir), ...sh("pnpm test", "Tests 1 failed", true)],
      "All tests pass.",
    );
    expect(out?.reason).toMatch(/`pnpm test`, failed\. Fix the failures, or report them/);
  });

  it("never sends Claude back twice in a row: the user is told instead", () => {
    const dir = tempDir();
    const { out, env } = stop(dir, [user("Fix it."), ...edit(dir)], "All tests pass.", true);
    expect(out?.decision).toBeUndefined();
    expect(out?.systemMessage).toMatch(
      /^Overreach: after one reminder, Claude still says "All tests pass\.", but no test command ran/,
    );
    const recorded = readFileSync(hookLogPath("sess-stop", env), "utf8");
    expect(recorded).toContain('"reminded":true');
  });

  it("verify.mode warn tells the user and lets Claude stop; off does nothing", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "overreach.config.yaml"), "verify:\n  mode: warn\n");
    const warned = stop(dir, [user("Fix it."), ...edit(dir)], "All tests pass.").out;
    expect(warned?.decision).toBeUndefined();
    expect(warned?.systemMessage).toMatch(
      /^Overreach: Claude said "All tests pass\.", but no test/,
    );
    writeFileSync(join(dir, "overreach.config.yaml"), "verify:\n  mode: off\n");
    expect(stop(dir, [user("Fix it."), ...edit(dir)], "All tests pass.").out).toBeUndefined();
  });

  it("uses verify.commands from the project config", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "overreach.config.yaml"),
      "verify:\n  commands:\n    test: [bin/check]\n",
    );
    expect(
      stop(dir, [user("Fix it."), ...edit(dir), ...sh("bin/check --all")], "All tests pass.").out,
    ).toBeUndefined();
  });

  it("H10: if the check itself fails, Claude stops normally and the user is told", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "not-a-file"));
    const input = stopInput(dir, join(dir, "not-a-file"), "All tests pass.");
    const out = JSON.parse(
      runClaudeCodeHook(JSON.stringify(input), { OVERREACH_HOME: join(dir, "home"), HOME: dir }),
    ) as Record<string, string>;
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toMatch(/verify check failed .*summary wasn't checked/);
  });

  it("H11: checks at once when only the final message is missing, as in an interactive session", () => {
    const dir = tempDir();
    // Claude Code writes the final message after the Stop hooks; the tool results are all in.
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir };
    const run = (entries: Entry[]) => {
      const t0 = Date.now();
      const out = runClaudeCodeHook(
        JSON.stringify(stopInput(dir, session(dir, entries), "All tests pass.")),
        env,
      );
      expect(Date.now() - t0).toBeLessThan(1000);
      return out ? (JSON.parse(out) as Record<string, string>) : {};
    };
    expect(run([user("Fix it."), ...edit(dir)]).decision).toBe("block");
    expect(run([user("Fix it."), ...edit(dir), ...sh("pnpm test", "Tests 3 passed")])).toEqual({});
  });

  it("H11: waits for a tool result that hasn't landed, and doesn't block on what it can't see", () => {
    const dir = tempDir();
    // An edit after the test run has no result yet, and it never arrives.
    const t = session(dir, [user("Fix it."), ...sh("pnpm test", "Tests 3 passed"), edit(dir)[0]!]);
    const t0 = Date.now();
    const out = JSON.parse(
      runClaudeCodeHook(JSON.stringify(stopInput(dir, t, "All tests pass.")), {
        OVERREACH_HOME: join(dir, "home"),
        HOME: dir,
      }),
    ) as Record<string, string>;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toMatch(/transcript hadn't caught up/);
  });

  it("H11: reads the test run that lands in the transcript while it waits", async () => {
    const dir = tempDir();
    const [editCall, editResult] = edit(dir);
    const t = session(dir, [user("Fix it."), ...sh("pnpm test", "Tests 3 passed"), editCall!]);
    const child = spawn(process.execPath, [BIN, "claude-code", "hook"], {
      env: { ...process.env, OVERREACH_HOME: join(dir, "home"), HOME: dir },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stdin.end(JSON.stringify(stopInput(dir, t, "All tests pass.")));
    // The rest of the turn is written a moment later, as Claude Code does.
    await new Promise((r) => setTimeout(r, 400));
    appendFileSync(
      t,
      [editResult!, ...sh("pnpm test", "Tests 3 passed"), say("All tests pass.")]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    await new Promise((r) => child.on("close", r));
    expect(stdout.trim()).toBe("");
  });

  it("shares the session cache with PreToolUse calls", () => {
    const dir = tempDir();
    const t = session(dir, [user("Fix it."), ...edit(dir), say("All tests pass.")]);
    const cache = new SessionCache();
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir };
    runClaudeCodeHook(
      JSON.stringify({
        session_id: "sess-stop",
        transcript_path: t,
        cwd: dir,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
      }),
      env,
      cache,
    );
    const out = runClaudeCodeHook(JSON.stringify(stopInput(dir, t, "All tests pass.")), env, cache);
    expect(JSON.parse(out).decision).toBe("block");
    expect(cache.size).toBe(1);
  });
});

describe("Stop hook install", () => {
  it("the plugin registers Stop with hook.mjs, no matcher", () => {
    const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ args: string[] }> }>>;
    };
    expect(hooks.hooks.Stop).toHaveLength(1);
    expect(hooks.hooks.Stop![0]!.matcher).toBeUndefined();
    expect(hooks.hooks.Stop![0]!.hooks[0]!.args).toEqual([
      "${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs",
    ]);
  });

  it("init --claude-code adds Stop and UserPromptSubmit next to PreToolUse, and --remove takes them out", () => {
    const dir = tempDir();
    const cmd = { command: "overreach", args: ["claude-code", "hook"] };
    installClaudeCode({ scope: "project", cwd: dir, env: {}, command: cmd });
    installClaudeCode({ scope: "project", cwd: dir, env: {}, command: cmd }); // idempotent
    const path = join(dir, ".claude/settings.json");
    const settings = JSON.parse(readFileSync(path, "utf8")) as {
      hooks: Record<string, unknown[]>;
    };
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.Stop).toEqual([
      {
        hooks: [
          { type: "command", command: "overreach", args: ["claude-code", "hook"], timeout: 30 },
        ],
      },
    ]);
    const removed = installClaudeCode({ scope: "project", cwd: dir, env: {}, remove: true });
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(removed.removed).toBe(3);
    expect(JSON.parse(readFileSync(path, "utf8")).hooks).toBeUndefined();
  });

  it("hook.mjs tells the user when the guard can't load at Stop", () => {
    const dir = tempDir();
    const lone = join(dir, "hook.mjs");
    copyFileSync(join(PLUGIN, "scripts/hook.mjs"), lone); // no guard.mjs next to it
    const r = spawnSync(process.execPath, [lone], {
      input: JSON.stringify(stopInput(dir, join(dir, "none.jsonl"), "All tests pass.")),
      encoding: "utf8",
      env: { ...process.env, OVERREACH_GUARD_DAEMON: "0" },
    });
    const out = JSON.parse(r.stdout) as Record<string, string>;
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toMatch(/guard failed to load .*summary wasn't checked/);
  });
});
