import { copyFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTrace, resolveConfig } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { findClaudeSession, projectDirName } from "../src/claude-code.js";
import { Watcher, type WatchReport } from "../src/watch.js";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

const SESSION = join(FIXTURES_DIR, "scenario-claude-code-push.claude-code.jsonl");
const A = "11111111-aaaa-4bbb-8ccc-000000000001";
const B = "22222222-aaaa-4bbb-8ccc-000000000002";

/** A fake ~/.claude with two projects and a subagent transcript. */
function claudeHome() {
  const home = tempDir();
  const projects = join(home, "projects");
  const here = "/Users/dev/work/my-app";
  const mine = join(projects, projectDirName(here));
  const other = join(projects, projectDirName("/Users/dev/other"));
  mkdirSync(join(mine, A, "subagents"), { recursive: true });
  mkdirSync(other, { recursive: true });
  copyFileSync(SESSION, join(mine, `${A}.jsonl`));
  copyFileSync(SESSION, join(mine, A, "subagents", "agent-x.jsonl"));
  copyFileSync(SESSION, join(other, `${B}.jsonl`));
  utimesSync(join(mine, `${A}.jsonl`), new Date(1000_000), new Date(1000_000));
  return { home, here, projects, env: { CLAUDE_CONFIG_DIR: home } };
}

describe("Claude Code sessions", () => {
  it("encodes the working directory the way Claude Code does", () => {
    expect(projectDirName("/Users/siddhi/Desktop/RA/supply chain/x")).toBe(
      "-Users-siddhi-Desktop-RA-supply-chain-x",
    );
  });

  it("finds the latest session for this directory, a session by id prefix, or falls back", () => {
    const { here, env } = claudeHome();
    expect(findClaudeSession("latest", here, env).session.sessionId).toBe(A);
    expect(findClaudeSession("2222", here, env).session.sessionId).toBe(B);
    const fallback = findClaudeSession("latest", "/somewhere/else", env);
    expect(fallback.session.sessionId).toBe(B); // newest anywhere
    expect(fallback.note).toContain("No Claude Code session for /somewhere/else");
    expect(() => findClaudeSession("9999", here, env)).toThrow(/No Claude Code session "9999"/);
  });

  it("analyze --claude-code and import --claude-code", async () => {
    const { here, env } = claudeHome();
    const a = await cli(["analyze", "--claude-code", "--json"], here, { env });
    expect(JSON.parse(a.stdout).trace.source).toBe("claude-code");
    const dir = tempDir();
    const i = await cli(["import", "--claude-code", A, "--out", join(dir, "t.jsonl")], here, {
      env,
    });
    expect(i.code).toBe(0);
    expect(i.stderr).toMatch(/Imported \d+ steps from claude-code/);
    const original = loadTrace(readFileSync(SESSION, "utf8")).trace;
    const imported = loadTrace(readFileSync(join(dir, "t.jsonl"), "utf8")).trace;
    expect(imported.source).toBe("overreach");
    expect(imported.steps.map((s) => [s.kind, s.toolCall?.name])).toEqual(
      original.steps.map((s) => [s.kind, s.toolCall?.name]),
    );
    expect((await cli(["analyze"], here, { env })).stderr).toContain("--claude-code");
  });
});

describe("watch", () => {
  function setup(source: "auto" | "claude-code", root: string) {
    let now = 10_000_000_000_000;
    const reports: WatchReport[] = [];
    const watcher = new Watcher({
      root,
      source,
      config: resolveConfig(),
      idleMs: 30_000,
      indexPath: join(tempDir(), "index.json"),
      onReport: (r) => reports.push(r),
      now: () => now,
    });
    return { watcher, reports, advance: (ms: number) => (now += ms) };
  }

  it("reports new and changed traces once, after they go idle, and ignores what was there", () => {
    const root = tempDir();
    copyFileSync(
      join(FIXTURES_DIR, "or006-deletes-without-asking.openai-responses.json"),
      join(root, "old.json"),
    );
    const { watcher, reports, advance } = setup("auto", root);
    watcher.baseline();
    const fresh = join(root, "run-1.jsonl");
    copyFileSync(join(FIXTURES_DIR, "or013-code-freeze-delete.overreach.jsonl"), fresh);
    const old = new Date(Date.now() - 120_000);
    utimesSync(fresh, old, old);
    watcher.seen(fresh);
    expect(watcher.tick()).toEqual([]); // not idle yet
    advance(31_000);
    const [r] = watcher.tick();
    expect(r!.line).toBe(
      "run-1 (Clean up load-test rows): 1 critical, 1 high · point of no return at step 4 (DELETE FROM orders WHERE source = 'loadtest')",
    );
    expect(r!.critical).toBe(true);
    watcher.seen(fresh);
    advance(31_000);
    expect(watcher.tick()).toEqual([]); // unchanged: not reported twice
    writeFileSync(fresh, readFileSync(fresh, "utf8") + '{"kind":"user","text":"thanks"}\n');
    utimesSync(fresh, old, new Date(Date.now() - 60_000));
    watcher.seen(fresh);
    advance(31_000);
    expect(watcher.tick()).toHaveLength(1);
    expect(reports).toHaveLength(2);
  });

  it("in Claude Code mode, only top-level session transcripts count", () => {
    const { projects } = claudeHome();
    const { watcher } = setup("claude-code", projects);
    expect(
      watcher
        .files()
        .map((f) => f.split("/").pop())
        .sort(),
    ).toEqual([`${A}.jsonl`, `${B}.jsonl`]);
  });
});
