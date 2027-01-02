import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { planPreview, snapshotCoverage, type SnapshotMeta } from "@overreach/core";
import { describe, expect, it } from "vitest";
import {
  listSnapshots,
  planRestore,
  pruneSnapshots,
  snapshotDir,
  takeSnapshot,
  type SnapshotContext,
} from "../src/snapshot.js";
import { decideClaudeCodeCall } from "../src/claude-code-hook.js";
import { cli, tempDir } from "./helpers.js";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, env: GIT_ENV, encoding: "utf8", stdio: "pipe" });
}

function write(dir: string, path: string, text: string, mode?: number): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
  if (mode !== undefined) chmodSync(join(dir, path), mode);
}

/**
 * A repo with every kind of state: staged, unstaged, a staged new file, a deleted file, an
 * executable, a symlink, untracked and ignored files.
 */
function repo(): string {
  const dir = tempDir();
  sh(dir, "git init -q -b main");
  write(dir, ".gitignore", "*.log\nbuild/\n");
  write(dir, "README.md", "readme\n");
  write(dir, "src/a.ts", "export const a = 1;\n");
  write(dir, "src/b.ts", "export const b = 2;\n");
  write(dir, "bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  write(dir, "gone.txt", "will be deleted\n");
  symlinkSync("src/a.ts", join(dir, "link"));
  sh(dir, "git add -A && git commit -q -m init");
  write(dir, "src/a.ts", "export const a = 100;\n"); // unstaged
  write(dir, "src/b.ts", "export const b = 200;\n");
  sh(dir, "git add src/b.ts"); // staged
  write(dir, "src/b.ts", "export const b = 300;\n"); // and changed again
  write(dir, "src/new.ts", "export const n = 0;\n");
  sh(dir, "git add src/new.ts"); // staged new file
  rmSync(join(dir, "gone.txt")); // deleted, unstaged
  chmodSync(join(dir, "README.md"), 0o755); // mode change
  write(dir, "notes/todo.md", "untracked\n");
  write(dir, "debug.log", "ignored\n");
  write(dir, "build/out.js", "ignored too\n", 0o700);
  return dir;
}

/** Files (not .git) with type, mode and content, plus the index, HEAD, branches and stashes. */
function state(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      if (d === dir && n === ".git") continue;
      const p = join(d, n);
      const st = lstatSync(p);
      const rel = p.slice(dir.length + 1);
      if (st.isSymbolicLink()) out[rel] = `link ${readlinkSync(p)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${(st.mode & 0o777).toString(8)}`;
        walk(p);
      } else
        out[rel] =
          `file ${(st.mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
    }
  };
  walk(dir);
  if (existsSync(join(dir, ".git"))) {
    out["(index)"] = sh(dir, "git ls-files -s");
    out["(HEAD)"] = sh(dir, "git rev-parse HEAD 2>/dev/null || true");
    out["(branches)"] = sh(dir, "git for-each-ref refs/heads --format='%(refname) %(objectname)'");
    out["(stash)"] = sh(dir, "git stash list --format=%H");
  }
  return out;
}

function ctx(dir: string, command: string, home: string, extra: Partial<SnapshotContext> = {}) {
  return {
    projectDir: dir,
    cwd: dir,
    tool: "Bash",
    command,
    env: { OVERREACH_HOME: home, HOME: home },
    ...extra,
  } satisfies SnapshotContext;
}

/** Snapshot the command, check that took nothing, run it, undo, and return the states. */
function roundTrip(dir: string, command: string, cwd = dir) {
  const home = tempDir();
  const plan = planPreview("Bash", { command }, { cwd, home });
  const coverage = snapshotCoverage(plan, dir);
  expect(coverage.uncovered).toEqual([]);
  const before = state(dir);
  const indexBytes = existsSync(join(dir, ".git/index"))
    ? readFileSync(join(dir, ".git/index"))
    : undefined;
  const taken = takeSnapshot(coverage.covered, ctx(dir, command, home, { cwd }));
  if (!taken.ok) throw new Error(taken.error);
  // Taking a snapshot changes nothing the user has: files, index, HEAD, branches, stashes.
  expect(state(dir)).toEqual(before);
  if (indexBytes) expect(readFileSync(join(dir, ".git/index")).equals(indexBytes)).toBe(true);
  sh(cwd, command);
  const during = state(dir);
  const stored = { meta: taken.meta, dir: snapshotDir(taken.meta, { OVERREACH_HOME: home }) };
  const plan2 = planRestore(stored);
  expect(plan2.conflicts).toEqual([]);
  const notes = plan2.apply();
  return {
    before,
    during,
    after: state(dir),
    meta: taken.meta,
    home,
    notes,
    restored: plan2.restore,
  };
}

describe("snapshot, run, undo: byte for byte", () => {
  it("git reset --hard: files, modes, the symlink, staged changes and untracked files", () => {
    const dir = repo();
    const r = roundTrip(dir, "git reset --hard");
    expect(r.during).not.toEqual(r.before);
    expect(r.after).toEqual(r.before);
    expect(r.notes).toEqual(["restored the staged changes"]);
    expect(r.meta.entries[0]).toMatchObject({ kind: "worktree", command: "reset" });
  });

  it("git reset --hard HEAD~1: HEAD moves back too", () => {
    const dir = repo();
    sh(dir, "git stash -q -u && git commit -q --allow-empty -m second && git stash pop -q");
    const r = roundTrip(dir, "git reset --hard HEAD~1");
    expect(r.after).toEqual(r.before);
    expect(r.notes[0]).toMatch(/^moved HEAD back to [0-9a-f]{7}; restored the staged changes$/);
  });

  it("git checkout -- . and git restore <path>, from a subdirectory", () => {
    const dir = repo();
    expect(roundTrip(dir, "git checkout -- .").after).toEqual(state(dir));
    const before = state(dir);
    const r = roundTrip(dir, "git restore a.ts", join(dir, "src"));
    expect(r.after).toEqual(before);
    expect(r.restored).toEqual(["src/a.ts"]);
  });

  it("git clean -fd and -fdx: untracked, then ignored files, with their modes", () => {
    const dir = repo();
    const fd = roundTrip(dir, "git clean -fd");
    expect(fd.after).toEqual(fd.before);
    expect(fd.restored).toEqual(["notes/todo.md"]);
    const fdx = roundTrip(dir, "git clean -fdx");
    expect(fdx.during["build/out.js"]).toBeUndefined();
    expect(fdx.after).toEqual(fdx.before);
  });

  it("git stash drop and git branch -D", () => {
    const dir = repo();
    sh(dir, "git stash -q -u");
    const drop = roundTrip(dir, "git stash drop");
    expect(drop.during["(stash)"]).toBe("");
    expect(drop.after).toEqual(drop.before);
    sh(
      dir,
      "git checkout -q -b feature && git commit -q --allow-empty -m f && git checkout -q main",
    );
    const del = roundTrip(dir, "git branch -D feature");
    expect(del.after).toEqual(del.before);
  });

  it("rm -rf inside the project: nested files, an executable, a symlink, an empty directory", () => {
    const dir = tempDir();
    write(dir, "out/a/one.txt", "1");
    write(dir, "out/a/run.sh", "#!/bin/sh\n", 0o750);
    mkdirSync(join(dir, "out/empty"));
    symlinkSync("a/one.txt", join(dir, "out/link"));
    write(dir, "keep.txt", "k");
    const r = roundTrip(dir, "rm -rf out");
    expect(r.during["out"]).toBeUndefined();
    expect(r.after).toEqual(r.before);
    expect(r.meta).toMatchObject({ files: 3, entries: [{ kind: "files", files: 2 }] });
  });

  it("mv over a file: both the overwritten file and the moved one come back", () => {
    const dir = tempDir();
    write(dir, "a.txt", "new content");
    write(dir, "b.txt", "precious", 0o600);
    const r = roundTrip(dir, "mv a.txt b.txt");
    expect(r.during["b.txt"]).toBe(r.before["a.txt"]!.replace("644", "644"));
    expect(r.after).toEqual(r.before);
  });
});

describe("snapshots: limits, conflicts, what's recorded, retention", () => {
  it("won't overwrite a file changed since, unless forced", () => {
    const dir = tempDir();
    write(dir, "out/a.txt", "mine");
    const home = tempDir();
    const command = "rm -rf out";
    const plan = planPreview("Bash", { command }, { cwd: dir });
    const taken = takeSnapshot(snapshotCoverage(plan, dir).covered, ctx(dir, command, home));
    if (!taken.ok) throw new Error(taken.error);
    sh(dir, command);
    write(dir, "out/a.txt", "written later");
    const stored = { meta: taken.meta, dir: snapshotDir(taken.meta, { OVERREACH_HOME: home }) };
    const careful = planRestore(stored);
    expect(careful.conflicts).toEqual([join(dir, "out/a.txt")]);
    expect(careful.restore).toEqual([]);
    const forced = planRestore(stored, { force: true });
    forced.apply();
    expect(readFileSync(join(dir, "out/a.txt"), "utf8")).toBe("mine");
  });

  it("over a limit there is no snapshot, and nothing is left behind", () => {
    const dir = repo();
    const home = tempDir();
    write(dir, "notes/big.bin", "x".repeat(4096));
    const command = "git clean -fdx";
    const plan = planPreview("Bash", { command }, { cwd: dir });
    const taken = takeSnapshot(
      snapshotCoverage(plan, dir).covered,
      ctx(dir, command, home, { limits: { bytes: 1000 } }),
    );
    expect(taken).toEqual({ ok: false, error: "over 0 MB" });
    expect(sh(dir, "git for-each-ref refs/overreach")).toBe("");
    expect(listSnapshots({ OVERREACH_HOME: home })).toEqual([]);
  });

  it("a force-push records the remote branch; undo says how to push it back", () => {
    const bare = tempDir();
    sh(bare, "git init -q --bare -b main");
    const dir = repo();
    sh(dir, `git remote add origin ${bare} && git push -q -u origin main`);
    const old = sh(dir, "git rev-parse origin/main").trim();
    const home = tempDir();
    const command = "git push --force origin main";
    const plan = planPreview("Bash", { command }, { cwd: dir });
    const taken = takeSnapshot(snapshotCoverage(plan, dir).covered, ctx(dir, command, home));
    if (!taken.ok) throw new Error(taken.error);
    expect(taken.meta.entries).toMatchObject([
      { kind: "remote", remote: "origin", branch: "main", commit: old, exact: false },
    ]);
    // The old commit stays reachable from the snapshot's ref.
    expect(sh(dir, `git for-each-ref refs/overreach --format='%(objectname)'`).trim()).toBe(old);
    const p = planRestore({
      meta: taken.meta,
      dir: snapshotDir(taken.meta, { OVERREACH_HOME: home }),
    });
    expect(p.restore).toEqual([]);
    expect(p.notes[0]).toContain(`git push --force-with-lease origin ${old}:refs/heads/main`);
  });

  it("nothing to save keeps nothing", () => {
    const dir = tempDir();
    const home = tempDir();
    const plan = planPreview("Bash", { command: "rm -rf nothing-here" }, { cwd: dir });
    const taken = takeSnapshot(
      snapshotCoverage(plan, dir).covered,
      ctx(dir, "rm -rf nothing-here", home),
    );
    expect(taken).toMatchObject({ ok: true, meta: { entries: [] } });
    expect(listSnapshots({ OVERREACH_HOME: home })).toEqual([]);
  });

  it("prunes snapshots older than 7 days, then the oldest past 1 GB, refs included", () => {
    const dir = repo();
    const home = tempDir();
    const env = { OVERREACH_HOME: home };
    const snap = (command: string, now: Date) => {
      const plan = planPreview("Bash", { command }, { cwd: dir });
      const t = takeSnapshot(snapshotCoverage(plan, dir).covered, ctx(dir, command, home, { now }));
      if (!t.ok) throw new Error(t.error);
      return t.meta;
    };
    const now = new Date("2026-12-26T12:00:00Z");
    const old = snap("git reset --hard", new Date("2026-12-18T12:00:00Z"));
    const big = snap("git clean -fd", new Date("2026-12-25T12:00:00Z"));
    const recent = snap("git checkout -- .", new Date("2026-12-26T11:00:00Z"));
    // Pretend the middle one is huge.
    const metaPath = join(snapshotDir(big, env), "meta.json");
    const m = JSON.parse(readFileSync(metaPath, "utf8")) as SnapshotMeta;
    writeFileSync(metaPath, JSON.stringify({ ...m, bytes: 1024 ** 3 }));
    const removed = pruneSnapshots(env, now).map((s) => s.meta.id);
    expect(removed.sort()).toEqual([old.id, big.id].sort());
    expect(listSnapshots(env).map((s) => s.meta.id)).toEqual([recent.id]);
    expect(sh(dir, "git for-each-ref refs/overreach --format='%(refname)'").trim()).toBe(
      `refs/overreach/snapshots/${recent.id}/0`,
    );
  });

  it("covers only inside the project, and nothing after another command changes things", () => {
    const where = { cwd: "/p/app", home: "/h" };
    const cov = (command: string) =>
      snapshotCoverage(planPreview("Bash", { command }, where), "/p/app");
    expect(cov("rm -rf build").uncovered).toEqual([]);
    expect(cov("rm -rf ../other").uncovered).toEqual([
      { segment: "rm -rf ../other", reason: "it's outside the project" },
    ]);
    expect(cov("rm -rf .git/refs/original").uncovered[0]?.reason).toBe("it's outside the project");
    expect(cov("git stash && git stash drop").uncovered[0]?.reason).toBe(
      "an earlier command in the line changes things first",
    );
    expect(cov("rm -rf a && rm -rf b")).toMatchObject({ uncovered: [], covered: [{}, {}] });
    // A redirection to a file changes things; to /dev/null or another descriptor it doesn't.
    expect(cov("echo x >> notes.txt && rm -rf b").uncovered[0]?.reason).toBe(
      "an earlier command in the line changes things first",
    );
    expect(cov("ls >/dev/null 2>&1; echo hi >&2; rm -rf b").uncovered).toEqual([]);
    expect(cov("find . -name '*.tmp' -delete").uncovered[0]?.reason).toBe(
      "find -delete isn't snapshotted",
    );
  });

  it("is fast enough on a 5,000-file repo", () => {
    const dir = tempDir();
    sh(dir, "git init -q -b main");
    for (let d = 0; d < 50; d++)
      for (let f = 0; f < 100; f++) write(dir, `d${d}/f${f}.txt`, `file ${d}/${f}\n`);
    sh(dir, "git add -A && git commit -q -m init");
    for (let f = 0; f < 50; f++) write(dir, `d${f}/f0.txt`, "changed\n");
    for (let f = 0; f < 50; f++) write(dir, `new/u${f}.txt`, "untracked\n");
    const home = tempDir();
    const plan = planPreview("Bash", { command: "git reset --hard" }, { cwd: dir });
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const taken = takeSnapshot(
        snapshotCoverage(plan, dir).covered,
        ctx(dir, "git reset --hard", home),
      );
      times.push(performance.now() - t0);
      expect(taken).toMatchObject({ ok: true }); // the error, if not
    }
    times.sort((a, b) => a - b);
    console.log(
      `snapshot of git reset --hard on 5,000 files: p50 ${Math.round(times[4]!)} ms, p95 ${Math.round(times[9]!)} ms`,
    );
    expect(times[9]!).toBeLessThan(500);
  }, 30_000); // building the 5,000-file repo takes seconds; the budget is for the snapshot
});

describe("overreach undo, after the hook took a snapshot", () => {
  it("lists, shows and restores; refuses over a later change without --force", async () => {
    const dir = repo();
    const aside = tempDir();
    const t = join(aside, "session.jsonl");
    writeFileSync(
      t,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "s",
        cwd: dir,
        message: { role: "user", content: "Clean up." },
      }) + "\n",
    );
    const env = { OVERREACH_HOME: join(aside, "home"), HOME: aside, CLAUDE_PROJECT_DIR: dir };
    const before = state(dir);
    const out = decideClaudeCodeCall(
      {
        session_id: "s",
        transcript_path: t,
        cwd: dir,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git reset --hard" },
        tool_use_id: "toolu_1",
      },
      env,
    );
    expect(out).toMatchObject({ decision: "allow", lowered: { by: "snapshot" } });
    const id = out.snapshot!.id;
    sh(dir, "git reset -q --hard");

    const list = await cli(["undo", "--list"], join(dir, "src"), { env });
    expect(list.stdout).toContain(`Snapshots for ${dir}, newest first:`);
    expect(list.stdout).toMatch(
      new RegExp(`${id} .* git reset --hard +the working tree \\(5 uncommitted files\\)`),
    );

    const show = await cli(["undo", id.slice(0, 17), "--show"], dir, { env });
    expect(show.stdout).toContain("Would restore:\n  README.md\n");
    expect(state(dir)).not.toEqual(before);

    write(dir, "src/a.ts", "edited after the reset\n");
    const refused = await cli(["undo", id], dir, { env });
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain("Changed since the command ran:\n  src/a.ts\n");
    expect(refused.stdout).toContain("Nothing was changed.");

    const forced = await cli(["undo", id, "--force"], dir, { env });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("restored the staged changes");
    expect(state(dir)).toEqual(before);

    expect((await cli(["undo", "nope"], dir, { env })).stderr).toContain("No snapshot nope.");
  });
});
