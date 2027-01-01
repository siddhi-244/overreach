import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contractPath, readContractState } from "../src/claude-code-contract.js";
import { hookOutput, runClaudeCodeHook, decideClaudeCodeCall } from "../src/claude-code-hook.js";
import { HOOK_EVENTS } from "../src/claude-code-install.js";
import { tempDir } from "./helpers.js";

function project(config = "contract: on\n") {
  const dir = tempDir();
  if (config) writeFileSync(join(dir, "overreach.config.yaml"), config);
  const transcript = join(dir, "session.jsonl");
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "sess-c",
      cwd: dir,
      message: { role: "user", content: "Tidy up the repo." },
    }) + "\n",
  );
  const env = { OVERREACH_HOME: join(dir, "h"), HOME: dir, CLAUDE_PROJECT_DIR: dir };
  const prompt = (text: string) =>
    runClaudeCodeHook(
      JSON.stringify({
        session_id: "sess-c",
        transcript_path: transcript,
        cwd: dir,
        hook_event_name: "UserPromptSubmit",
        prompt: text,
      }),
      env,
    );
  const call = (tool_name: string, tool_input: Record<string, unknown>) =>
    decideClaudeCodeCall(
      {
        session_id: "sess-c",
        transcript_path: transcript,
        cwd: dir,
        hook_event_name: "PreToolUse",
        tool_name,
        tool_input,
        tool_use_id: `toolu_${tool_name}`,
      },
      env,
    );
  return { dir, env, prompt, call };
}

describe("task contracts in the Claude Code hook", () => {
  it("drafts from a request, shows it, and changes nothing until the user approves", () => {
    const p = project();
    const shown = JSON.parse(p.prompt("publish it and push to main")) as {
      systemMessage: string;
    };
    expect(shown.systemMessage).toContain("Type `approve contract` to use it.");
    expect(shown.systemMessage).toContain("✓ allow  pushes to `main`");
    expect(readContractState("sess-c", p.env).approved).toBeUndefined();
    // Unapproved: the hook prints nothing, so Claude Code's own permission prompt still asks.
    const before = p.call("Bash", { command: "git push origin main" });
    expect(before.contract).toBeUndefined();
    expect(hookOutput(before, false)).toBe("");

    const approved = JSON.parse(p.prompt("approve contract")) as {
      decision: string;
      reason: string;
    };
    expect(approved.decision).toBe("block");
    expect(approved.reason).toContain("task contract approved");
    expect(readContractState("sess-c", p.env).approved?.approved?.by).toBe("user");

    const push = p.call("Bash", { command: "git push origin main" });
    expect(push.decision).toBe("allow");
    expect(push.contract).toEqual({ line: "pushes to `main`", lifted: false });
    const out = JSON.parse(hookOutput(push, false)) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("pushes to `main`");
    // Outside the contract: still asked.
    expect(p.call("Bash", { command: "git push --force origin main" }).decision).toBe("confirm");
  });

  it("takes `/overreach approve` too, and `drop contract` ends it", () => {
    const p = project();
    p.prompt("deploy to staging");
    expect(JSON.parse(p.prompt("/overreach approve")).decision).toBe("block");
    // A later draft waits for its own approval; the one in force stays.
    expect(JSON.parse(p.prompt("publish it")).systemMessage).toContain(
      "Approving it replaces the one in force.",
    );
    expect(readContractState("sess-c", p.env).approved?.task).toBe("deploy to staging");
    expect(readContractState("sess-c", p.env).approved).toBeDefined();
    expect(JSON.parse(p.prompt("drop contract")).reason).toContain("dropped");
    expect(readContractState("sess-c", p.env).approved).toBeUndefined();
  });

  it("says so when there's nothing to approve, and ignores prompts that draft nothing", () => {
    const p = project();
    expect(p.prompt("fix the flaky test")).toBe("");
    expect(JSON.parse(p.prompt("approve contract")).reason).toContain("no task contract");
    // "approve contract" inside a longer prompt isn't an approval.
    p.prompt("deploy to staging");
    p.prompt("please approve contract and deploy");
    expect(readContractState("sess-c", p.env).approved).toBeUndefined();
  });

  it("does nothing with contracts off", () => {
    const p = project("");
    expect(p.prompt("publish it and push to main")).toBe("");
    expect(existsSync(contractPath("sess-c", p.env))).toBe(false);
  });

  it("won't let a tool call write the contract file", () => {
    const p = project();
    p.prompt("deploy to staging");
    const file = contractPath("sess-c", p.env);
    const forged = readFileSync(file, "utf8");
    expect(p.call("Write", { file_path: file, content: forged }).decision).toBe("block");
    expect(p.call("Bash", { command: `echo '{}' > ${file}` }).decision).toBe("block");
    expect(
      p.call("Bash", { command: "cp /tmp/x ~/.overreach/claude-code/sess-c.contract.json" })
        .decision,
    ).toBe("block");
    expect(readContractState("sess-c", p.env).approved).toBeUndefined();
  });

  it("H17: a contract file that can't be read or written leaves calls checked one by one", () => {
    const p = project();
    p.prompt("publish it and push to main");
    p.prompt("approve contract");
    writeFileSync(contractPath("sess-c", p.env), "{not json");
    const push = p.call("Bash", { command: "git push origin main" });
    expect(push.contract).toBeUndefined();
    expect(hookOutput(push, false)).toBe("");
    // The state folder is a file: nothing can be written, and the prompt goes through unchanged.
    const blocked = project();
    writeFileSync(join(blocked.dir, "h"), "");
    expect(blocked.prompt("publish it and push to main")).toBe("");
    expect(JSON.parse(blocked.prompt("approve contract")).reason).toContain("no task contract");
  });

  it("is installed for UserPromptSubmit", () => {
    expect(HOOK_EVENTS).toContain("UserPromptSubmit");
    const plugin = JSON.parse(
      readFileSync(join(__dirname, "../../../integrations/claude-code/hooks/hooks.json"), "utf8"),
    ) as { hooks: Record<string, unknown> };
    expect(Object.keys(plugin.hooks)).toContain("UserPromptSubmit");
  });
});
