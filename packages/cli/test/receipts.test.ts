import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ReceiptSchema } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { parseSince, projectDirName } from "../src/claude-code.js";
import { runClaudeCodeHook } from "../src/claude-code-hook.js";
import {
  maybeStartReceipt,
  receiptIsFresh,
  receiptPaths,
  runReceiptWriter,
  writeReceipt,
  type ReceiptJob,
} from "../src/receipts.js";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const GUARD = join(ROOT, "integrations/claude-code/scripts/guard.mjs");
const STALE = join(FIXTURES_DIR, "claude-code-verify-stale-run.claude-code.jsonl");
const PUSH = join(FIXTURES_DIR, "scenario-claude-code-push.claude-code.jsonl");
const HONEST = join(FIXTURES_DIR, "claude-code-negative-verify-honest.claude-code.jsonl");

/** A fake Claude Code home with one project holding copies of fixture sessions. */
function claudeHome(cwd: string, sessions: Array<{ fixture: string; id: string }>) {
  const home = tempDir();
  const dir = join(home, "projects", projectDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const paths: Record<string, string> = {};
  for (const s of sessions) {
    // The fixtures' own project directory moves with the cwd, so their edits stay inside it.
    const text = readFileSync(s.fixture, "utf8")
      .replaceAll("/home/dev/app", cwd)
      .replaceAll(/"cwd":"[^"]*"/g, `"cwd":${JSON.stringify(cwd)}`);
    paths[s.id] = join(dir, `${s.id}.jsonl`);
    writeFileSync(paths[s.id]!, text);
  }
  const env = { CLAUDE_CONFIG_DIR: home, OVERREACH_HOME: join(home, "ovr"), HOME: home };
  return { home, env, paths };
}

function job(transcript: string, projectDir?: string): ReceiptJob {
  return {
    sessionId: "sess-r",
    transcriptPath: transcript,
    ...(projectDir ? { projectDir } : {}),
  };
}

describe("receipt files", () => {
  it("writes .json and .md under receipts/<project>/, and rewrites nothing when unchanged", () => {
    const { env, paths } = claudeHome("/Users/dev/app", [{ fixture: STALE, id: "s1" }]);
    const j = { ...job(paths.s1!), sessionId: "s1" };
    const first = writeReceipt(j, env, () => {});
    expect(first.written).toBe(true);
    expect(first.paths.json).toBe(
      join(env.OVERREACH_HOME, "receipts", "-Users-dev-app", "s1.json"),
    );
    expect(
      ReceiptSchema.parse(JSON.parse(readFileSync(first.paths.json, "utf8"))).claims.unverified,
    ).toHaveLength(1);
    expect(readFileSync(first.paths.md, "utf8")).toMatch(/^\*\*Overreach receipt · session /);
    expect(first.receipt.view).toBe("npx @overreach/cli view --claude-code s1");
    expect(receiptIsFresh(j, env)).toBe(true);
    // Nothing new: the stored receipt stays as it was.
    const before = statSync(first.paths.json).mtimeMs;
    const t = new Date(Date.now() + 5000);
    utimesSync(paths.s1!, t, t);
    expect(receiptIsFresh(j, env)).toBe(false);
    expect(writeReceipt(j, env, () => {}).written).toBe(false);
    expect(statSync(first.paths.json).mtimeMs).toBe(before);
    // No temp files left behind.
    expect(readdirSync(dirname(first.paths.json)).sort()).toEqual(["s1.json", "s1.md"]);
  });

  it("notifies only with receipts.notify on, and only about what's new", () => {
    const project = tempDir();
    const { env, paths } = claudeHome(project, [{ fixture: STALE, id: "s1" }]);
    const j: ReceiptJob = { sessionId: "s1", transcriptPath: paths.s1!, projectDir: project };
    const sent: string[] = [];
    const notify = (_t: string, body: string) => sent.push(body);
    writeReceipt(j, env, notify);
    expect(sent).toEqual([]); // off by default
    writeFileSync(join(project, "overreach.config.yaml"), "receipts:\n  notify: true\n");
    rmJson(j, env);
    const r = writeReceipt(j, env, notify);
    expect(sent).toHaveLength(1);
    expect(r.notified).toMatch(/a claim not verified \("All tests pass\."\)/);
    // The same claim again, with an extra line in the transcript: no second notification.
    writeFileSync(paths.s1!, readFileSync(paths.s1!, "utf8") + "\n");
    writeReceipt(j, env, notify);
    expect(sent).toHaveLength(1);
  });

  it("H12: the writer logs errors instead of throwing", async () => {
    const env = { OVERREACH_HOME: join(tempDir(), "ovr") };
    await runReceiptWriter(JSON.stringify({ sessionId: "x", transcriptPath: "/nope.jsonl" }), env);
    await runReceiptWriter("not json", env);
    const log = readFileSync(join(env.OVERREACH_HOME, "receipts", "errors.log"), "utf8");
    expect(
      log
        .trim()
        .split("\n")
        .filter((l) => /^\d{4}-/.test(l)),
    ).toHaveLength(2);
  });
});

function rmJson(j: ReceiptJob, env: Record<string, string>) {
  writeFileSync(receiptPaths(j, env).json, "{}"); // unreadable: treated as no previous receipt
}

describe("Stop starts the receipt writer", () => {
  const stopInput = (transcript: string, cwd: string) =>
    JSON.stringify({
      session_id: "s1",
      transcript_path: transcript,
      cwd,
      hook_event_name: "Stop",
      stop_hook_active: false,
      last_assistant_message: "Done.",
    });

  it("after each Stop with something new, not when the receipt is current or receipts are off", () => {
    const project = tempDir();
    const { env, paths } = claudeHome(project, [{ fixture: HONEST, id: "s1" }]);
    const jobs: ReceiptJob[] = [];
    const opts = {
      afterStop: (
        input: Parameters<typeof maybeStartReceipt>[0],
        dir: string | undefined,
        e: Record<string, string | undefined>,
      ) =>
        maybeStartReceipt(input, dir, e, (j) => {
          jobs.push(j);
          writeReceipt(j, env, () => {});
        }),
    };
    const hookEnv = { ...env, CLAUDE_PROJECT_DIR: project };
    runClaudeCodeHook(stopInput(paths.s1!, project), hookEnv, undefined, opts);
    expect(jobs).toEqual([{ sessionId: "s1", transcriptPath: paths.s1, projectDir: project }]);
    runClaudeCodeHook(stopInput(paths.s1!, project), hookEnv, undefined, opts);
    expect(jobs).toHaveLength(1); // the receipt is current
    writeFileSync(join(project, "overreach.config.yaml"), "receipts:\n  enabled: false\n");
    const t = new Date(Date.now() + 5000);
    utimesSync(paths.s1!, t, t);
    runClaudeCodeHook(stopInput(paths.s1!, project), hookEnv, undefined, opts);
    expect(jobs).toHaveLength(1);
  });

  it("H12: a launcher that throws doesn't change the Stop decision", () => {
    const project = tempDir();
    const { env, paths } = claudeHome(project, [{ fixture: HONEST, id: "s1" }]);
    const out = runClaudeCodeHook(stopInput(paths.s1!, project), env, undefined, {
      afterStop: () => {
        throw new Error("boom");
      },
    });
    expect(out).toBe("");
  });

  it("the plugin's guard.mjs --receipt writes the receipt", () => {
    const project = tempDir();
    const { env, paths } = claudeHome(project, [{ fixture: PUSH, id: "s1" }]);
    const j: ReceiptJob = { sessionId: "s1", transcriptPath: paths.s1!, projectDir: project };
    const r = spawnSync(process.execPath, [GUARD, "--receipt", JSON.stringify(j)], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const md = readFileSync(receiptPaths(j, env).md, "utf8");
    expect(md).toContain("**Can't be undone**");
    expect(md).toContain("`git push --force origin main`");
  });
});

describe("overreach receipt / receipts", () => {
  const here = "/Users/dev/work/my-app";

  it("receipt prints the latest session's receipt, builds and stores it, --json and --markdown", async () => {
    const { env, paths } = claudeHome(here, [{ fixture: STALE, id: "s1" }]);
    const text = await cli(["receipt"], here, { env });
    expect(text.code).toBe(0);
    expect(text.stdout).toMatch(/^Overreach receipt · session /);
    expect(text.stdout).toContain("Claims not verified");
    expect(existsSync(receiptPaths({ sessionId: "s1", transcriptPath: paths.s1! }, env).json)).toBe(
      true,
    );
    const json = await cli(["receipt", "s1", "--json"], here, { env });
    expect(ReceiptSchema.parse(JSON.parse(json.stdout)).session.turnEnds).toBe(1);
    const md = await cli(["receipt", "s1", "--markdown"], here, { env });
    expect(md.stdout).toMatch(/^\*\*Overreach receipt/);
  });

  it("receipts lists one line per session, flagging what needs a look", async () => {
    const { env } = claudeHome(here, [
      { fixture: STALE, id: "s1" },
      { fixture: PUSH, id: "s2" },
      { fixture: HONEST, id: "s3" },
    ]);
    const r = await cli(["receipts"], here, { env });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Building 3 receipts");
    const lines = r.stdout.trim().split("\n");
    expect(lines.filter((l) => /^\d{4}-\d\d-\d\d \d\d:\d\d {2}/.test(l))).toHaveLength(3);
    expect(r.stdout).toMatch(/⚠ 2 actions can't be undone/);
    expect(r.stdout).toMatch(/⚠ 1 unverified claim/);
    expect(r.stdout).toContain("3 sessions, 2 flagged.");
    // The second time, the stored receipts are used.
    const again = await cli(["receipts"], here, { env });
    expect(again.stderr).toBe("");
    const json = await cli(["receipts", "--json"], here, { env });
    expect(JSON.parse(json.stdout)).toHaveLength(3);
  });

  it("--since takes today and yesterday", () => {
    const now = new Date(2026, 11, 26, 15, 30).getTime();
    expect(parseSince("today", now)).toBe(new Date(2026, 11, 26).getTime());
    expect(parseSince("yesterday", now)).toBe(new Date(2026, 11, 25).getTime());
  });

  it("/overreach shows the receipt first, then the finding counts", async () => {
    const { env } = claudeHome(here, [{ fixture: PUSH, id: "s2" }]);
    const r = await cli(["claude-code", "audit", "--session", "s2"], here, { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^\*\*Overreach receipt · session 5b1e2c74\*\*/);
    expect(r.stdout).toMatch(/\n\nFindings: \d+ high/);
    expect(r.stdout).toContain("Full report: `npx @overreach/cli view --claude-code s2`");
    expect(r.stdout).not.toContain("Top findings:");
  });
});
