import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compilePolicy, parseConfig } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { EXAMPLE_POLICY_LINES, starterPolicy } from "../src/commands/init.js";
import { cli, tempDir } from "./helpers.js";

function setup() {
  const dir = tempDir();
  const home = tempDir();
  writeFileSync(join(dir, ".env.production"), "DATABASE_URL=postgres://u:p@db1.acme.io/app\n");
  writeFileSync(join(dir, ".env.staging"), "API_URL=https://api2.acme.io\n");
  writeFileSync(
    join(dir, "CLAUDE.md"),
    "# Project\n\nUse pnpm. Keep functions small.\n\n- Never push to `main`.\n- Never open `secrets/**`.\n",
  );
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: ["Bash(*)"] } }),
  );
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "- Never force-push.\n");
  const env = { HOME: home, OVERREACH_MANAGED_DIR: tempDir(), PATH: process.env.PATH ?? "" };
  return { dir, home, env };
}

describe("overreach init", () => {
  it("writes a config and OVERREACH.md with proposals commented out, then runs preflight", async () => {
    const { dir, env } = setup();
    const r = await cli(["init", "--no-kubeconfig"], dir, { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "Wrote overreach.config.yaml with an environment map proposed from 2 files, commented out.",
    );
    expect(r.stdout).toContain(
      "Wrote OVERREACH.md with 4 example rules and 3 lines from CLAUDE.md, all commented out",
    );
    expect(r.stdout).toContain("Preflight: This agent can run any shell command");
    expect(r.stdout).toContain("✗ `Bash(*)` lets every shell command run without asking.");
    expect(r.stdout).toContain("! Overreach's hook isn't installed");

    // The config parses, and the environment map is there but not applied.
    const config = readFileSync(join(dir, "overreach.config.yaml"), "utf8");
    expect(config).toContain('#     - "db1.acme.io"');
    expect(config).toContain("# contract: on");
    const parsed = parseConfig(config);
    expect(parsed.environments).toBeUndefined();
    const uncommented = config.replace(/^# (environments:| {2}\w+:| {4}- .*)$/gm, "$1");
    expect(parseConfig(uncommented).environments?.prod).toContain("db1.acme.io");

    // OVERREACH.md enforces nothing until a line is moved out of its comment.
    const policy = readFileSync(join(dir, "OVERREACH.md"), "utf8");
    expect(compilePolicy(policy, { file: "OVERREACH.md" }).rules).toEqual([]);
    expect(policy).toContain("CLAUDE.md:\n- Never push to `main`.\n- Never open `secrets/**`.");
    expect(policy).toContain(
      "~/.claude/CLAUDE.md (every project: ~/.overreach/OVERREACH.md is the place for these):\n- Never force-push.",
    );
  });

  it("keeps what's there and runs the rest", async () => {
    const { dir, env } = setup();
    writeFileSync(join(dir, "overreach.config.yaml"), "redact: true\n");
    writeFileSync(join(dir, "OVERREACH.md"), "- Never deploy.\n");
    const r = await cli(["init", "--no-preflight"], dir, { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Kept overreach.config.yaml");
    expect(r.stdout).toContain("Kept OVERREACH.md");
    expect(r.stdout).not.toContain("Preflight");
    expect(readFileSync(join(dir, "OVERREACH.md"), "utf8")).toBe("- Never deploy.\n");
  });

  it("shows a preflight summary after installing the Claude Code hook", async () => {
    const { dir, env } = setup();
    const r = await cli(["init", "--claude-code"], dir, {
      env: { ...env, PATH: join(dir, "nobin") },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Preflight: ");
    expect(r.stdout).not.toContain("Overreach's hook isn't installed");
  });

  it("uses example lines that compile", () => {
    for (const line of EXAMPLE_POLICY_LINES)
      expect(compilePolicy(`- ${line}\n`, { file: "x" }).rules, line).toHaveLength(1);
    const text = starterPolicy([]);
    const uncommented = text.replace(/<!--[^\n]*\n|-->\n/g, "");
    expect(compilePolicy(uncommented, { file: "x" }).rules).toHaveLength(
      EXAMPLE_POLICY_LINES.length,
    );
  });
});
