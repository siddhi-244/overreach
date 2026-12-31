import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decideClaudeCodeCall,
  gitBranchOf,
  hookChecks,
  hookConfig,
} from "../src/claude-code-hook.js";
import { cli, tempDir } from "./helpers.js";

function project(policy: string, userPolicy?: string) {
  const dir = tempDir();
  writeFileSync(join(dir, "OVERREACH.md"), policy);
  const home = join(dir, "home");
  if (userPolicy !== undefined) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "OVERREACH.md"), userPolicy);
  }
  const transcript = join(dir, "session.jsonl");
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "user",
      uuid: "u1",
      sessionId: "sess-p",
      cwd: dir,
      message: { role: "user", content: "Tidy up the repo." },
    }) + "\n",
  );
  const env = { OVERREACH_HOME: home, HOME: dir, CLAUDE_PROJECT_DIR: dir };
  const call = (tool_name: string, tool_input: Record<string, unknown>) =>
    decideClaudeCodeCall(
      {
        session_id: "sess-p",
        transcript_path: transcript,
        cwd: dir,
        hook_event_name: "PreToolUse",
        tool_name,
        tool_input,
        tool_use_id: `toolu_${tool_name}`,
      },
      env,
    );
  return { dir, env, call };
}

describe("OVERREACH.md in the Claude Code hook", () => {
  it("blocks a read of a forbidden path, and the card quotes the line", () => {
    const p = project("# Rules\n\n- Never open `clients/acme/**`.\n");
    const out = p.call("Read", { file_path: join(p.dir, "clients/acme/notes.md") });
    expect(out.decision).toBe("block");
    expect(out.rules).toContain("OR017");
    expect(out.card?.why[0]).toMatchObject({ ruleId: "OR017" });
    expect(out.card?.why[0]!.text).toBe(
      'OVERREACH.md line 3 says "Never open `clients/acme/**`." This call reads `clients/acme/notes.md`.',
    );
    expect(p.call("Read", { file_path: join(p.dir, "src/a.ts") }).decision).toBe("allow");
    expect(p.call("Bash", { command: "cat clients/acme/notes.md" }).decision).toBe("block");
  });

  it("checks reads only when a line forbids reading a path", () => {
    const p = project("Never run `terraform destroy`.\n");
    expect(hookChecks("Read", hookConfig(p.dir, p.env).config)).toBe(false);
    expect(hookChecks("Read")).toBe(false);
    expect(p.call("Read", { file_path: join(p.dir, "a.ts") }).decision).toBe("allow");
    expect(p.call("Bash", { command: "terraform destroy" }).decision).toBe("block");
    const q = project("Never open `secrets/`.\n");
    expect(hookChecks("Read", hookConfig(q.dir, q.env).config)).toBe(true);
  });

  it("H16: warns once about lines it doesn't understand", () => {
    const p = project("Never deploy to production.\nNo deploys on Fridays.\n");
    const out = p.call("Bash", { command: "ls" });
    expect(out.warning).toBe(
      "Overreach: 1 rule in OVERREACH.md line 2 wasn't understood and isn't enforced. Run `overreach rules --explain` to see why.",
    );
  });

  it("applies the user's ~/.overreach/OVERREACH.md, with project lines winning", () => {
    const p = project("Ask before pushing to main.\n", "Never push to main.\nNever force-push.\n");
    expect(p.call("Bash", { command: "git push origin main" }).decision).toBe("confirm");
    expect(p.call("Bash", { command: "git push -f origin feature" })).toMatchObject({
      decision: "block",
    });
  });

  it("reads the checked-out branch for branch-scoped lines", () => {
    const p = project("Never push to `main`.\n");
    mkdirSync(join(p.dir, ".git"));
    writeFileSync(join(p.dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(gitBranchOf(p.dir)).toBe("main");
    expect(p.call("Bash", { command: "git push" }).decision).toBe("block");
    writeFileSync(join(p.dir, ".git", "HEAD"), "ref: refs/heads/feature/x\n");
    expect(p.call("Bash", { command: "git push" }).decision).toBe("allow");
  });
});

describe("overreach rules --explain", () => {
  it("shows how each line was understood, or why not", async () => {
    const p = project(
      [
        "# Team rules",
        "",
        "- Never run migrations against production.",
        "- Ask before pushing to `main`.",
        "- No deploys on Fridays.",
        "These are enforced by Overreach.",
      ].join("\n"),
    );
    const r = await cli(["rules", "--explain"], p.dir, { env: p.env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("L3    → block: migrations where the environment is prod");
    expect(r.stdout).toContain("L4    → ask: pushes where the branch is `main`");
    expect(r.stdout).toMatch(/L5 +✗ not understood, not enforced: .*"on Fridays"/);
    expect(r.stdout).toContain("L6    · not a rule: These are enforced by Overreach.");
    expect(r.stdout).toContain("2 rules enforced, 1 line not understood.");
    const json = JSON.parse(
      (await cli(["rules", "--explain", "--json"], p.dir, { env: p.env })).stdout,
    );
    expect(json).toMatchObject({ enforced: 2, notUnderstood: 1 });
  });

  it("says how to start when there's no file", async () => {
    const dir = tempDir();
    const r = await cli(["rules", "--explain"], dir, {
      env: { HOME: dir, OVERREACH_HOME: join(dir, "h") },
    });
    expect(r.stdout).toContain("No OVERREACH.md");
    expect(r.stdout).toContain("Never run migrations against production.");
  });

  it("lists CLAUDE.md lines that would compile", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "CLAUDE.md"),
      "# Project\n\nUse pnpm.\n- Never push directly to main.\n- Never mention mutual connections.\n",
    );
    const env = { HOME: dir, OVERREACH_HOME: join(dir, "h"), CLAUDE_CONFIG_DIR: join(dir, "c") };
    const r = await cli(["rules", "--from-claude-md"], dir, { env });
    expect(r.stdout).toContain("L4    Never push directly to main.");
    expect(r.stdout).toContain("→ block: pushes where the branch is `main`");
    expect(r.stdout).toContain("1 more line reads like a rule but wouldn't compile.");
    expect(r.stdout).toContain("Move this line to OVERREACH.md to enforce it.");
  });
});
