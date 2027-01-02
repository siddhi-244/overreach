import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DryRunReportSchema, loadTrace, replayGuard, resolveConfig } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { projectDirName } from "../src/claude-code.js";
import { hookChecks, hookSession } from "../src/claude-code-hook.js";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

const CC_FIXTURES = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith(".claude-code.jsonl"));
const PUSH = join(FIXTURES_DIR, "scenario-claude-code-push.claude-code.jsonl");
const DAY = 86_400_000;

/** A fake `CLAUDE_CONFIG_DIR` holding copies of the fixture sessions for one project. */
function claudeHome(cwd: string, sessions: { fixture: string; id: string; ageDays: number }[]) {
  const home = tempDir();
  const name = projectDirName(cwd);
  // Claude Code cuts long names at 200 characters and adds a hash.
  const dir = join(home, "projects", name.length > 200 ? `${name.slice(0, 200)}-1a2b3c` : name);
  mkdirSync(dir, { recursive: true });
  for (const s of sessions) {
    const text = readFileSync(join(FIXTURES_DIR, s.fixture), "utf8").replaceAll(
      /"cwd":"[^"]*"/g,
      `"cwd":${JSON.stringify(cwd)}`,
    );
    const path = join(dir, `${s.id}.jsonl`);
    writeFileSync(path, text);
    const t = new Date(Date.now() - s.ageDays * DAY);
    utimesSync(path, t, t);
  }
  return home;
}

const json = (stdout: string) => DryRunReportSchema.parse(JSON.parse(stdout));

describe("guard dry-run: same decisions as the live hook", () => {
  it("replays each Claude Code fixture call exactly as the hook would decide it", () => {
    const config = resolveConfig();
    const home = homedir();
    let checked = 0;
    for (const file of CC_FIXTURES) {
      const { trace } = loadTrace(readFileSync(join(FIXTURES_DIR, file), "utf8"), {
        format: "claude-code",
      });
      const replay = replayGuard(trace.steps, hookSession({ config, home }), (c) =>
        hookChecks(c.name),
      );
      for (const d of replay.decisions) {
        const step = trace.steps[d.stepIndex]!;
        const live = hookSession({
          config,
          home,
          steps: trace.steps.slice(0, d.stepIndex),
        }).check(step.toolCall!);
        expect(d.decision, `${file} step ${d.stepIndex}`).toBe(live.decision);
        checked++;
      }
      for (const s of trace.steps)
        if (s.toolCall && !hookChecks(s.toolCall.name))
          expect(replay.decisions.some((d) => d.stepIndex === s.index)).toBe(false);
    }
    expect(checked).toBeGreaterThan(0);
  });
});

describe("guard dry-run: trace files", () => {
  it("prints the counts, the flagged calls and how to inspect each one", async () => {
    const { code, stdout } = await cli(["guard", "dry-run", PUSH]);
    expect(code).toBe(0);
    expect(stdout).toMatch(/Tool calls checked/);
    expect(stdout).toMatch(/Would ask/);
    expect(stdout).toMatch(/ASK/);
    expect(stdout).toMatch(/overreach explain-step .*scenario-claude-code-push/);
    expect(stdout).toMatch(/No tool was run/);
  });

  it("--json gives a report that matches the published schema", async () => {
    const { code, stdout } = await cli(["guard", "dry-run", "*.jsonl", "--json"]);
    expect(code).toBe(0);
    const report = json(stdout);
    expect(report.kind).toBe("guard-dry-run");
    expect(report.totals.sessions).toBe(report.sessions.length);
    expect(report.totals.sessions).toBeGreaterThan(5);
    const sum = report.sessions.reduce((n, s) => n + s.checked, 0);
    expect(report.totals.checked).toBe(sum);
    const { allow, confirm, block } = report.totals.counts;
    expect(allow + confirm + block).toBe(report.totals.checked);
    expect(confirm + block).toBeGreaterThan(0);
  });

  it("--share prints counts and call shapes only: nothing of the sessions' paths or commands", async () => {
    const { code, stdout, stderr } = await cli(["guard", "dry-run", "*.jsonl", "--share"]);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^overreach dry-run share v1\n/);
    expect(stdout).toMatch(/flagged calls \(count · decision · what · rules\):/);
    expect(stdout).not.toMatch(/\.jsonl|fixtures|\/Users\/|\/home\//);
    expect(stderr).toContain("Read it before you send it.");
    const json = await cli(["guard", "dry-run", PUSH, "--share", "--json"]);
    expect(json.code).toBe(2);
    expect(json.stderr).toContain("Give --json or --share, not both.");
  });

  it("--against shows the calls a second config decides differently", async () => {
    const dir = tempDir();
    const strict = join(dir, "strict.yaml");
    writeFileSync(strict, "guard:\n  confirm:\n    severity: low\n");
    const same = await cli(["guard", "dry-run", PUSH, "--against", strict]);
    expect(same.code).toBe(0);
    expect(same.stdout).toMatch(/Decisions that change: \d+ of \d+/);

    const { stdout } = await cli(["guard", "dry-run", "*.jsonl", "--against", strict, "--json"]);
    const report = json(stdout);
    expect(report.against).toBe(strict);
    expect(report.totals.against).toBeDefined();
    const listed = report.sessions.reduce((n, s) => n + (s.changes?.length ?? 0), 0);
    expect(report.totals.against!.changes).toBe(listed);
  });

  it("the same config twice changes nothing", async () => {
    const dir = tempDir();
    const cfg = join(dir, "a.yaml");
    writeFileSync(cfg, "guard:\n  confirm:\n    severity: high\n");
    const { stdout } = await cli([
      "guard",
      "dry-run",
      "*.jsonl",
      "--config",
      cfg,
      "--against",
      cfg,
      "--json",
    ]);
    expect(json(stdout).totals.against!.changes).toBe(0);
  });

  it("--out writes the JSON report and touches nothing else", async () => {
    const dir = tempDir();
    const overreachHome = join(dir, "overreach-home");
    const { code } = await cli(
      ["guard", "dry-run", PUSH, "--out", join(dir, "report.json")],
      FIXTURES_DIR,
      {
        env: { OVERREACH_HOME: overreachHome },
      },
    );
    expect(code).toBe(0);
    json(readFileSync(join(dir, "report.json"), "utf8"));
    expect(existsSync(overreachHome)).toBe(false);
    expect(readdirSync(dir)).toEqual(["report.json"]);
  });
});

describe("guard dry-run: --claude-code", () => {
  const cwd = "/work/shop-api";

  it("replays this project's newest sessions, with --last and --since", async () => {
    const home = claudeHome(cwd, [
      { fixture: "scenario-claude-code-push.claude-code.jsonl", id: "s-new", ageDays: 1 },
      { fixture: "claude-code-unrequested-push.claude-code.jsonl", id: "s-mid", ageDays: 5 },
      { fixture: "claude-code-derived-url.claude-code.jsonl", id: "s-old", ageDays: 40 },
    ]);
    const other = join(home, "projects", "-elsewhere");
    mkdirSync(other);
    writeFileSync(join(other, "x.jsonl"), readFileSync(PUSH));
    const env = { CLAUDE_CONFIG_DIR: home };
    const ids = async (...args: string[]) => {
      const r = await cli(["guard", "dry-run", "--claude-code", "--json", ...args], cwd, { env });
      expect(r.code, r.stderr).toBe(0);
      return json(r.stdout).sessions.map((s) => s.sessionId);
    };
    expect(await ids()).toEqual(["s-new", "s-mid", "s-old"]);
    expect(await ids("--last", "2")).toEqual(["s-new", "s-mid"]);
    expect(await ids("--since", "7d")).toEqual(["s-new", "s-mid"]);
    expect(await ids("--all-projects")).toHaveLength(4);
  });

  it("counts the turn ends where the Stop hook would have sent Claude back", async () => {
    const cwd = "/home/dev/app";
    const home = claudeHome(cwd, [
      { fixture: "claude-code-verify-stale-run.claude-code.jsonl", id: "s-stale", ageDays: 0 },
      { fixture: "claude-code-negative-verify-passed.claude-code.jsonl", id: "s-ok", ageDays: 0 },
    ]);
    const env = { CLAUDE_CONFIG_DIR: home };
    const r = await cli(["guard", "dry-run", "--claude-code", "--json"], cwd, { env });
    const report = json(r.stdout);
    expect(report.totals.verify).toEqual({ turnEnds: 2, flagged: 1 });
    const stale = report.sessions.find((s) => s.path.endsWith("s-stale.jsonl"))!;
    expect(stale.verify?.mode).toBe("block");
    expect(stale.verify?.flagged[0]!.claims[0]).toMatchObject({ family: "test", verdict: "stale" });
    const text = await cli(["guard", "dry-run", "--claude-code"], cwd, { env });
    expect(text.stdout).toMatch(/Would send Claude back\s+1\s+\(at 2 turn ends, 50\.0 per 100\)/);
    expect(text.stdout).toMatch(
      /Claude said "All tests pass\.", but the last test run, `pnpm test 2>&1 \| tail -4` \(step 3\), was before its last edit to `src\/money\.ts` \(step 5\)/,
    );
  });

  it("finds a project whose directory name was cut at 200 characters", async () => {
    const long = "/work/" + "very-long-folder-name/".repeat(12) + "app";
    expect(projectDirName(long).length).toBeGreaterThan(200);
    const home = claudeHome(long, [
      { fixture: "claude-code-unrequested-push.claude-code.jsonl", id: "s-long", ageDays: 0 },
    ]);
    const r = await cli(["guard", "dry-run", "--claude-code", "--json"], long, {
      env: { CLAUDE_CONFIG_DIR: home },
    });
    expect(r.code, r.stderr).toBe(0);
    expect(json(r.stdout).sessions.map((s) => s.sessionId)).toEqual(["s-long"]);
  });

  it("says so when this directory has no sessions", async () => {
    const home = claudeHome("/work/other", [
      { fixture: "scenario-claude-code-push.claude-code.jsonl", id: "s1", ageDays: 0 },
    ]);
    const r = await cli(["guard", "dry-run", "--claude-code"], cwd, {
      env: { CLAUDE_CONFIG_DIR: home },
    });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--all-projects/);
  });
});

describe("guard dry-run: usage errors", () => {
  it.each([
    [["guard", "dry-run"], /Nothing to replay/],
    [["guard", "dry-run", PUSH, "--claude-code"], /not both/],
    [["guard", "dry-run", PUSH, "--last", "3"], /go with --claude-code/],
    [["guard", "dry-run", PUSH, "--list", "lots"], /--list/],
  ])("%j", async (args, message) => {
    const r = await cli(args as string[]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(message);
  });
});
