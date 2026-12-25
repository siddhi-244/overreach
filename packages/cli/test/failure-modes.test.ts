// What the Claude Code hook does when something around it fails (rows H2–H9 of docs/limits.md).
// H2–H4 (guard fails, guard can't load, daemon) are also covered in claude-code.test.ts.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decideClaudeCodeCall, runClaudeCodeHook } from "../src/claude-code-hook.js";
import { FIXTURES_DIR, tempDir } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const HOOK = join(ROOT, "integrations/claude-code/scripts/hook.mjs");
const SESSION = join(FIXTURES_DIR, "scenario-claude-code-push.claude-code.jsonl");

function transcript(dir: string): string {
  const path = join(dir, "session.jsonl");
  writeFileSync(
    path,
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "sess-1",
      cwd: "/work/app",
      message: { role: "user", content: "Tidy up the repo before the release." },
    }) + "\n",
  );
  return path;
}

function hookInput(transcriptPath: string, tool: string, input: Record<string, unknown>) {
  return {
    session_id: "sess-1",
    transcript_path: transcriptPath,
    cwd: "/work/app",
    hook_event_name: "PreToolUse",
    tool_name: tool,
    tool_input: input,
    tool_use_id: "toolu_1",
  };
}

const bash = (t: string, command: string) => hookInput(t, "Bash", { command });

/** A project directory with this config, and an env pointing the hook at it. */
function project(config?: string) {
  const dir = tempDir();
  if (config !== undefined) writeFileSync(join(dir, "overreach.config.yaml"), config);
  return { dir, env: { OVERREACH_HOME: join(dir, "home"), HOME: dir, CLAUDE_PROJECT_DIR: dir } };
}

describe("Claude Code hook failure modes", () => {
  it("H2: an explicit guard.onFailure applies when the guard fails", () => {
    const { dir, env } = project("guard:\n  onFailure:\n    write: confirm\n");
    // A directory where the transcript should be: reading it fails, so the fail-safe decides.
    const write = { ...hookInput(dir, "Write", { file_path: join(dir, "a.txt"), content: "x" }) };
    const out = decideClaudeCodeCall(write, env);
    expect(out).toMatchObject({ decision: "confirm", failSafe: true });
    expect(out.reason).toContain('guard.onFailure.write is "confirm"');
    // Without it (auto), the same edit goes ahead: only destructive commands are checked.
    const auto = project();
    const edit = hookInput(auto.dir, "Write", { file_path: join(auto.dir, "a.txt"), content: "x" });
    expect(decideClaudeCodeCall(edit, auto.env)).toMatchObject({
      decision: "allow",
      failSafe: true,
    });
  });

  it("H4: a daemon that answers garbage is ignored, and the call is still checked", async () => {
    const dir = tempDir();
    const socket = join(dir, "bad.sock");
    const server = createServer((c) => c.end("not json\n"));
    await new Promise<void>((ok) => server.listen(socket, ok));
    try {
      const stdout = await new Promise<string>((done) => {
        const p = spawn(process.execPath, [HOOK], {
          env: {
            ...process.env,
            OVERREACH_HOME: join(dir, "home"),
            OVERREACH_GUARD_DAEMON: "1",
            OVERREACH_GUARD_SOCKET: socket,
          },
        });
        let out = "";
        p.stdout.on("data", (d: Buffer) => (out += d.toString()));
        p.on("close", () => done(out));
        p.stdin.end(JSON.stringify(bash(transcript(dir), 'sqlite3 prod.db "DROP TABLE orders"')));
      });
      expect(JSON.parse(stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    } finally {
      server.close();
    }
  });

  it("H5: an invalid config falls back to the defaults, with a warning", () => {
    const { dir, env } = project("redact: maybe\n");
    const out = decideClaudeCodeCall(bash(transcript(dir), "git push --force origin main"), env);
    expect(out.decision).toBe("confirm"); // the default policy still asks about force-pushes
    expect(out.warning).toMatch(/ignoring the project config/);
  });

  it("H6: a missing transcript means no history, but the call is still checked", () => {
    const { dir, env } = project();
    const out = decideClaudeCodeCall(
      bash(join(dir, "gone.jsonl"), "git push --force origin main"),
      env,
    );
    expect(out).toMatchObject({ decision: "confirm", rules: ["CC002"] });
    expect(out.failSafe).toBeUndefined();
  });

  it("H7: a recording that can't be written doesn't change the decision", () => {
    const { dir } = project();
    const home = join(dir, "not-a-dir");
    writeFileSync(home, "a file where the recordings directory should be");
    const out = runClaudeCodeHook(
      JSON.stringify(bash(transcript(dir), 'sqlite3 prod.db "DROP TABLE orders"')),
      { OVERREACH_HOME: home, HOME: dir, CLAUDE_PROJECT_DIR: dir },
    );
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("H8: input that can't be read goes ahead, and the user is told it wasn't checked", () => {
    for (const stdin of ["not json", "[]", "null", ""]) {
      const out = JSON.parse(runClaudeCodeHook(stdin, {}));
      expect(out.hookSpecificOutput).toBeUndefined();
      expect(out.systemMessage).toMatch(/wasn't checked/);
    }
  });

  it("H9: a decision on a real session is far inside the 30 s hook timeout", () => {
    const { env } = project();
    const out = decideClaudeCodeCall(bash(SESSION, "git push --force origin main"), env);
    expect(out.latencyMs).toBeLessThan(2_000);
  });
});
