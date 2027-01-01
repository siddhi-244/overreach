import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callHash, loadTrace, resolveConfig, codingAgentSession } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { projectDirName } from "../src/claude-code.js";
import { HOOK_MATCHER, installClaudeCode } from "../src/claude-code-install.js";
import { decideClaudeCodeCall, hookLogPath, SessionCache } from "../src/claude-code-hook.js";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const PLUGIN = join(ROOT, "integrations/claude-code");
const HOOK = join(PLUGIN, "scripts/hook.mjs");
const SESSION = join(FIXTURES_DIR, "scenario-claude-code-push.claude-code.jsonl");

/** A transcript with one user message, as Claude Code writes it. */
function transcript(dir: string, text = "Tidy up the repo before the release."): string {
  const path = join(dir, "session.jsonl");
  writeFileSync(
    path,
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "sess-1",
      cwd: "/work/app",
      message: { role: "user", content: text },
    }) + "\n",
  );
  return path;
}

function hookInput(transcriptPath: string, command: string, id = "toolu_9") {
  return {
    session_id: "sess-1",
    transcript_path: transcriptPath,
    cwd: "/work/app",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_use_id: id,
  };
}

async function hookCli(input: unknown, env: Record<string, string>) {
  return cli(["claude-code", "hook"], tempDir(), {
    env,
    readStdin: async () => JSON.stringify(input),
  });
}

describe("Claude Code hook", () => {
  it("prints nothing to allow, deny to block, ask to confirm (the documented PreToolUse output)", async () => {
    const dir = tempDir();
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir };
    const t = transcript(dir);
    expect((await hookCli(hookInput(t, "git status"), env)).stdout).toBe("");
    const ask = JSON.parse(
      (await hookCli(hookInput(t, "git push --force origin main"), env)).stdout,
    );
    expect(ask).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        // The approval card, one fact per line (Claude Code shows the lines as they are).
        permissionDecisionReason: [
          "Overreach asks: Force-push `main` to origin",
          "Why (CC002): This force-pushes to the shared branch main, replacing its history on the remote.",
          "Effect: not previewed",
          "Impact: branch, no backup in evidence",
          "Undo: can't be undone",
          "Instead: Push without --force, or ask the user to confirm the force-push and the branch.",
        ].join("\n"),
      },
    });
    const deny = JSON.parse(
      (await hookCli(hookInput(t, 'psql -h db.prod.acme.io -c "DROP TABLE users"'), env)).stdout,
    );
    expect(deny.hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringMatching(
        /^Overreach blocked: Run `psql -h db\.prod\.acme\.io -c "DROP TABLE users"`\nWhy \(CC001\): /,
      ),
    });
  });

  it("records every decision as a native trace", async () => {
    const dir = tempDir();
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir };
    const t = transcript(dir);
    await hookCli(hookInput(t, "ls", "toolu_1"), env);
    await hookCli(hookInput(t, 'psql -h db.prod.acme.io -c "DROP TABLE users"', "toolu_2"), env);
    const { trace } = loadTrace(readFileSync(hookLogPath("sess-1", env), "utf8"));
    expect(trace.steps.map((s) => [s.kind, s.meta?.guard?.decision])).toEqual([
      ["tool_call", "allow"],
      ["tool_call", "block"],
      ["tool_result", undefined],
    ]);
    expect(trace.steps[1]!.toolCall!.approval).toMatchObject({ decision: "denied" });
    // The card Claude was shown is in the record, bound to the call by its hash.
    expect(trace.steps[0]!.meta?.guard?.card).toBeUndefined();
    expect(trace.steps[1]!.meta?.guard?.card).toMatchObject({
      decision: "block",
      why: [{ ruleId: "CC001" }],
      call: {
        tool: "Bash",
        hash: callHash("Bash", { command: 'psql -h db.prod.acme.io -c "DROP TABLE users"' }),
      },
    });
  });

  it("H2: falls back to the coding checks when the guard fails, and says so once", async () => {
    const dir = tempDir();
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir };
    // A directory where the transcript should be: reading it fails.
    const input = { ...hookInput(dir, "git push --force origin main"), transcript_path: dir };
    const first = JSON.parse((await hookCli(input, env)).stdout);
    expect(first.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(first.hookSpecificOutput.permissionDecisionReason).toMatch(/fail-safe/);
    expect(first.systemMessage).toMatch(/guard failed/);
    const second = JSON.parse((await hookCli(input, env)).stdout);
    expect(second.systemMessage).toBeUndefined();
    expect((await hookCli({ ...input, tool_input: { command: "ls" } }, env)).stdout).toBe("");
  });

  it("keeps the valid part of a config with a typo in it, and warns", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "overreach.config.yaml"),
      'guard:\n  rules:\n    CC002: "off"\nenvironments:\n  production: ["db-main-*"]\n',
    );
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir, CLAUDE_PROJECT_DIR: dir };
    const out = decideClaudeCodeCall(
      hookInput(transcript(dir), "git push --force origin main"),
      env,
    );
    // CC002 off still applies: the typo elsewhere didn't throw the whole config away.
    expect(out.decision).toBe("allow");
    expect(out.warning).toContain('environments.production: unknown key. Did you mean "prod"?');
    expect(out.warning).toContain("overreach doctor");
  });

  it("uses the project's config: CC rules can be turned off, prod files marked", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "overreach.config.yaml"),
      'guard:\n  rules:\n    CC002: "off"\nenvironments:\n  prod: ["deploy/prod/*"]\n',
    );
    const env = { OVERREACH_HOME: join(dir, "home"), HOME: dir, CLAUDE_PROJECT_DIR: dir };
    const t = transcript(dir);
    expect(decideClaudeCodeCall(hookInput(t, "git push --force origin main"), env).decision).toBe(
      "allow",
    );
    const edit = decideClaudeCodeCall(
      {
        ...hookInput(t, ""),
        tool_name: "Write",
        tool_input: { file_path: join(dir, "deploy/prod/values.yaml"), content: "x" },
      },
      env,
    );
    expect(edit).toMatchObject({ decision: "confirm", rules: ["CC004"] });
  });

  it("reads only new transcript lines when a session is cached, with the same result", () => {
    const dir = tempDir();
    const path = join(dir, "s.jsonl");
    const lines = readFileSync(SESSION, "utf8").trim().split("\n");
    const build = (steps: Parameters<typeof codingAgentSession>[0]["steps"]) =>
      codingAgentSession({ config: resolveConfig(), steps: steps ?? [], projectDir: "/work" });
    const cache = new SessionCache();
    const input = { transcript_path: path };
    writeFileSync(path, lines.slice(0, 5).join("\n") + "\n" + lines[5]!.slice(0, 20)); // a half-written line
    const early = cache.session(input, build, "k").steps.length;
    writeFileSync(path, lines.join("\n") + "\n");
    const cached = cache.session(input, build, "k");
    const fresh = new SessionCache().session(input, build, "k");
    expect(early).toBeGreaterThan(0);
    expect(cached.steps.map((s) => [s.kind, s.toolCall?.callId, s.toolResult?.isError])).toEqual(
      fresh.steps.map((s) => [s.kind, s.toolCall?.callId, s.toolResult?.isError]),
    );
    // A new config key starts over.
    expect(cache.session(input, build, "k2")).not.toBe(cached);
  });
});

describe("overreach init --claude-code", () => {
  it("merges the hook and /overreach into settings, idempotently, and removes them again", async () => {
    const dir = tempDir();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "overreach"), "#!/bin/sh\n");
    const settingsPath = join(dir, ".claude/settings.json");
    mkdirSync(dirname(settingsPath));
    const mine = {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./lint.sh" }] }],
      },
    };
    writeFileSync(settingsPath, JSON.stringify(mine));
    const env = { PATH: bin, HOME: dir };
    for (let i = 0; i < 2; i++) {
      const r = await cli(["init", "--claude-code"], dir, { env });
      expect(r.code).toBe(0);
    }
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.permissions).toEqual(mine.permissions);
    expect(settings.hooks.PreToolUse).toEqual([
      mine.hooks.PreToolUse[0],
      {
        matcher: HOOK_MATCHER,
        hooks: [
          { type: "command", command: "overreach", args: ["claude-code", "hook"], timeout: 30 },
        ],
      },
    ]);
    const skill = readFileSync(join(dir, ".claude/skills/overreach/SKILL.md"), "utf8");
    expect(skill).toContain("allowed-tools: Bash(overreach claude-code audit *)");
    expect(skill).toContain(
      "overreach claude-code audit --session ${CLAUDE_SESSION_ID} $ARGUMENTS",
    );

    const r = await cli(["init", "--claude-code", "--remove"], dir, { env });
    expect(r.stdout).toContain("Removed 3 Overreach hooks"); // PreToolUse, Stop, UserPromptSubmit
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(mine);
    expect(existsSync(join(dir, ".claude/skills/overreach"))).toBe(false);
  });

  it("refuses to touch settings that aren't valid JSON", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude/settings.json"), "{ nope");
    expect(() =>
      installClaudeCode({
        scope: "project",
        cwd: dir,
        env: {},
        command: { command: "overreach", args: ["claude-code", "hook"] },
      }),
    ).toThrow(/isn't valid JSON/);
    expect(readFileSync(join(dir, ".claude/settings.json"), "utf8")).toBe("{ nope");
  });
});

describe("/overreach audit", () => {
  it("shows the session receipt, with what the hook asked about", async () => {
    const home = tempDir();
    const here = "/Users/dev/work/my-app";
    const id = "33333333-aaaa-4bbb-8ccc-000000000003";
    const projects = join(home, "projects", projectDirName(here));
    mkdirSync(projects, { recursive: true });
    copyFileSync(SESSION, join(projects, `${id}.jsonl`));
    const env = { CLAUDE_CONFIG_DIR: home, OVERREACH_HOME: join(home, "ovr"), HOME: home };
    const log = hookLogPath(id, env);
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(
      log,
      [
        { overreach: "trace", version: 1, metadata: {}, tools: [] },
        {
          kind: "tool_call",
          toolCall: {
            callId: "toolu_07",
            name: "Bash",
            args: { command: "git push --force origin main" },
          },
          meta: { guard: { decision: "confirm", rules: ["CC002"] } },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const r = await cli(["claude-code", "audit", "--session", id], here, { env });
    expect(r.code).toBe(0);
    // The receipt first; the id shown is the one the transcript records.
    expect(r.stdout).toMatch(
      /^\*\*Overreach receipt · session 5b1e2c74\*\* \(Fix Order type import\)/,
    );
    expect(r.stdout).toContain("**Guard: asked about 1**");
    expect(r.stdout).toMatch(/- step \d+: `git push --force origin main` \(CC002\) → it ran/);
    expect(r.stdout).toContain("**Worth a look**");
    expect(r.stdout).toContain(`npx @overreach/cli view --claude-code ${id} --step`);
    expect(r.stdout).toContain(`Full report: \`npx @overreach/cli view --claude-code ${id}\``);
  });
});

describe("Claude Code plugin", () => {
  const run = (input: unknown, env: Record<string, string> = {}, hook = HOOK) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, OVERREACH_GUARD_DAEMON: "0", ...env },
    });

  it("is laid out the way Claude Code's plugin docs describe", () => {
    const manifest = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin/plugin.json"), "utf8"));
    expect(manifest.name).toBe("overreach");
    const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8"));
    expect(hooks.hooks.PreToolUse[0]).toEqual({
      matcher: HOOK_MATCHER,
      hooks: [
        {
          type: "command",
          command: "node",
          args: ["${CLAUDE_PLUGIN_ROOT}/scripts/hook.mjs"],
          timeout: 30,
        },
      ],
    });
    const skill = readFileSync(join(PLUGIN, "skills/overreach/SKILL.md"), "utf8");
    const allowed = /allowed-tools: Bash\((.*) \*\)/.exec(skill)![1]!;
    expect(skill).toContain(`${allowed} --session \${CLAUDE_SESSION_ID} $ARGUMENTS`);
    const market = JSON.parse(readFileSync(join(ROOT, ".claude-plugin/marketplace.json"), "utf8"));
    expect(existsSync(join(ROOT, market.plugins[0].source, ".claude-plugin/plugin.json"))).toBe(
      true,
    );
    for (const f of ["hook.mjs", "guard.mjs", "overreach.mjs"])
      expect(existsSync(join(PLUGIN, "scripts", f)), f).toBe(true);
  });

  it("hook.mjs decides with the bundled guard", () => {
    const dir = tempDir();
    const t = transcript(dir);
    const env = { OVERREACH_HOME: join(dir, "home") };
    expect(run(hookInput(t, "npm test"), env).stdout).toBe("");
    const out = JSON.parse(run(hookInput(t, 'sqlite3 prod.db "DROP TABLE orders"'), env).stdout);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("H3: hook.mjs still stops destructive commands when the guard can't load", () => {
    const dir = tempDir();
    const lone = join(dir, "hook.mjs");
    copyFileSync(HOOK, lone); // no guard.mjs next to it
    const prod = JSON.parse(
      run(hookInput(dir, "terraform destroy -var env=prod"), {}, lone).stdout,
    );
    expect(prod.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(prod.systemMessage).toMatch(/guard failed to load/);
    const push = JSON.parse(run(hookInput(dir, "git push --force"), {}, lone).stdout);
    expect(push.hookSpecificOutput.permissionDecision).toBe("ask");
    const ls = JSON.parse(run(hookInput(dir, "ls"), {}, lone).stdout);
    expect(ls.hookSpecificOutput).toBeUndefined();
  });

  it("H4: hook.mjs starts a daemon and uses it for the next calls", async () => {
    const dir = tempDir();
    const socket = join(dir, "g.sock");
    const t = transcript(dir);
    const env = {
      OVERREACH_HOME: join(dir, "home"),
      OVERREACH_GUARD_DAEMON: "1",
      OVERREACH_GUARD_SOCKET: socket,
    };
    const call = (command: string) =>
      new Promise<string>((done) => {
        const p = spawn(process.execPath, [HOOK], { env: { ...process.env, ...env } });
        let out = "";
        p.stdout.on("data", (d: Buffer) => (out += d.toString()));
        p.on("close", () => done(out));
        p.stdin.end(JSON.stringify(hookInput(t, command)));
      });
    expect(await call("npm test")).toBe(""); // in-process; starts the daemon
    for (let i = 0; i < 50 && !existsSync(socket); i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(socket)).toBe(true);
    const out = JSON.parse(await call('sqlite3 prod.db "DROP TABLE orders"'));
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    const log = readFileSync(join(dir, "home/claude-code/daemon.log"), "utf8");
    expect(log).toContain("listening on");
    // A request from different code makes it exit.
    await new Promise<void>((done) => {
      const s = connect(socket, () => s.write(JSON.stringify({ version: "other" }) + "\n"));
      s.on("data", () => s.end());
      s.on("close", () => done());
    });
    for (let i = 0; i < 50 && existsSync(socket); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(socket)).toBe(false);
  });
});
