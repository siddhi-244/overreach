import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  codingHits,
  describeResult,
  lowerForPreview,
  planPreview,
  previewEffect,
  type ProbeOutcome,
  type ProbeResult,
} from "@overreach/core";
import { describe, expect, it } from "vitest";
import { decideClaudeCodeCall, hookOutput } from "../src/claude-code-hook.js";
import { runPreview } from "../src/preview.js";
import { tempDir } from "./helpers.js";

/** The results that count files: rm, find -delete, git clean. */
type FileResult = Extract<ProbeResult, { missing: string[] }>;

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  // No background maintenance after a commit: it would write to .git while a probe is checked.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
};

function sh(cwd: string, command: string): string {
  return execSync(command, { cwd, env: GIT_ENV, encoding: "utf8", stdio: "pipe" });
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/**
 * A repo with every kind of file: committed and unchanged, committed and modified, untracked,
 * and ignored.
 */
function repo(): string {
  const dir = tempDir();
  sh(dir, "git init -q -b main");
  write(dir, ".gitignore", "*.log\nbuild/\n");
  write(dir, "README.md", "readme\n");
  write(dir, "mix/clean.txt", "clean\n");
  write(dir, "mix/changed.txt", "one\ntwo\n");
  sh(dir, "git add -A && git commit -q -m init");
  write(dir, "mix/changed.txt", "one\nTWO\nthree\n");
  write(dir, "mix/new.txt", "new\n");
  write(dir, "mix/debug.log", "log\n");
  write(dir, "build/out.js", "out\n");
  return dir;
}

/** Everything in the directory, `.git` included, with sizes and times: any write shows up. */
function treeState(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      const st = lstatSync(p);
      const hash = st.isFile() ? createHash("sha256").update(readFileSync(p)).digest("hex") : "";
      out.push(`${p.slice(dir.length)} ${st.size} ${st.mtimeMs} ${hash}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n === ".git") continue;
      const p = join(d, n);
      if (lstatSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** Plan and probe a command in `cwd`, checking that probing changed nothing. */
function measure(command: string, cwd: string, budget = { ms: 10_000 }) {
  const before = treeState(cwd);
  const plan = planPreview("Bash", { command }, { cwd, home: "/nonexistent-home" });
  const outcomes = runPreview(plan, budget);
  expect(treeState(cwd)).toEqual(before);
  const results = outcomes.map((o) => {
    if (!o.ok) throw new Error(o.error);
    return o.result;
  });
  return { plan, outcomes, results, effect: previewEffect(plan, outcomes) };
}

const ask = (ruleId: string) => ({
  decision: "confirm" as const,
  findings: [{ ruleId, verdict: "confirm" as const }],
});

describe("measured preview: probes agree with what the command then does", () => {
  it("rm -rf: counts files and bytes, and sorts them by what git can restore", () => {
    const dir = repo();
    const { results, effect } = measure("rm -rf mix", dir);
    const r = results[0] as FileResult;
    expect(r).toMatchObject({ files: 4, clean: 1, modified: 1, untracked: 1, ignored: 1 });
    const before = files(dir);
    const size = before
      .filter((p) => p.includes("/mix/"))
      .reduce((n, p) => n + lstatSync(p).size, 0);
    expect(r.bytes).toBe(size);
    sh(dir, "rm -rf mix");
    expect(before.length - files(dir).length).toBe(r.files);
    expect(effect).toEqual({
      kind: "measured",
      text: "Would delete 4 files (28 B); 1 has uncommitted changes, 1 is untracked, 1 is ignored by git, 1 git can restore",
      affected: 4,
    });
  });

  it("rm with a glob matches what the shell expands, dotfiles excluded", () => {
    const dir = tempDir();
    for (const f of ["a.log", "b.log", ".c.log", "d.txt"]) write(dir, f, "x");
    const { results } = measure("rm -f *.log", dir);
    expect(results[0]).toMatchObject({ files: 2, outside: 2 });
    sh(dir, "rm -f *.log");
    expect(files(dir).map((p) => p.slice(dir.length + 1))).toEqual([".c.log", "d.txt"]);
  });

  it("rm without -r skips directories, as rm does", () => {
    const dir = repo();
    const { results } = measure("rm -f mix README.md", dir);
    expect(results[0]).toMatchObject({ files: 1, clean: 1 });
  });

  it("a missing target measures zero; restorable or zero lowers a CC003 ask, anything else doesn't", () => {
    const dir = repo();
    const gone = measure("rm -rf old-backup", dir);
    expect(gone.effect?.text).toBe("Nothing to delete: `old-backup` doesn't exist");
    expect(lowerForPreview(ask("CC003"), [hit("CC003")], gone.plan, gone.outcomes)).toBe("allow");
    // A file git can restore.
    const clean = measure("rm -rf mix/clean.txt", dir);
    expect(clean.effect?.text).toBe(
      "Would delete 1 file (6 B); all are committed and unchanged, so git can restore them",
    );
    expect(lowerForPreview(ask("CC003"), [hit("CC003")], clean.plan, clean.outcomes)).toBe("allow");
    const mixed = measure("rm -rf mix", dir);
    expect(lowerForPreview(ask("CC003"), [hit("CC003")], mixed.plan, mixed.outcomes)).toBe(
      "confirm",
    );
    // Another rule deciding too: unchanged.
    const both = {
      decision: "confirm" as const,
      findings: [...ask("CC003").findings, { ruleId: "OR009", verdict: "confirm" as const }],
    };
    expect(lowerForPreview(both, [hit("CC003")], gone.plan, gone.outcomes)).toBe("confirm");
  });

  it("over the file budget: a lower bound, estimated, never lowered", () => {
    const dir = tempDir();
    for (let i = 0; i < 30; i++) write(dir, `many/f${i}.txt`, "x");
    const plan = planPreview("Bash", { command: "rm -rf many" }, { cwd: dir });
    const outcomes = runPreview(plan, { files: 10 });
    expect(previewEffect(plan, outcomes)).toMatchObject({
      kind: "estimated",
      text: expect.stringMatching(/^Would delete at least 10 files/),
    });
    expect(lowerForPreview(ask("CC003"), [hit("CC003")], plan, outcomes)).toBe("confirm");
  });

  it("find -delete: counts the files the same expression matches", () => {
    const dir = tempDir();
    for (const f of ["a/x.tmp", "a/b/y.tmp", "a/keep.txt", "z.tmp"]) write(dir, f, "xx");
    const { results } = measure("find a -name '*.tmp' -delete", dir);
    expect(results[0]).toMatchObject({ files: 2 });
    sh(dir, "find a -name '*.tmp' -delete");
    expect(files(dir).length).toBe(2);
    expect(
      planPreview("Bash", { command: "find . -exec rm {} \\; -delete" }, { cwd: dir }),
    ).toMatchObject({ probes: [], unmeasured: [expect.stringContaining("find")] });
  });

  it("mv over an existing file names it and its state", () => {
    const dir = repo();
    const { effect } = measure("mv mix/new.txt README.md", dir);
    expect(effect?.text).toBe("Would overwrite `README.md` (7 B, committed, git can restore it)");
    expect(measure("mv mix/new.txt fresh.txt", dir).effect?.text).toBe("Overwrites nothing");
    expect(measure("mv -n mix/new.txt README.md", dir).effect?.text).toBe("Overwrites nothing");
  });

  it("git reset --hard: the files it discards, the untracked it keeps, the commits it leaves", () => {
    const dir = repo();
    const { results, effect } = measure("git reset --hard", dir);
    expect(results[0]).toMatchObject({ changed: 1, added: 2, removed: 1, untracked: 1 });
    expect(effect?.text).toBe("Would discard changes in 1 file (+2 −1) and keep 1 untracked file");
    sh(dir, "git reset -q --hard");
    expect(sh(dir, "git status --porcelain -uall").trim()).toBe("?? mix/new.txt");

    sh(dir, "git commit -q --allow-empty -m second");
    const back = measure("git reset --hard HEAD~1", dir);
    expect(back.results[0]).toMatchObject({ changed: 0, commitsLeft: 1 });
    const old = sh(dir, "git rev-parse HEAD").trim();
    sh(dir, "git reset -q --hard HEAD~1");
    expect(sh(dir, `git rev-list --count ${old} --not --branches`).trim()).toBe("1");
  });

  it("git reset --hard on a clean tree measures nothing to discard and lowers the CC002 ask", () => {
    const dir = repo();
    sh(dir, "git checkout -q -- . && git clean -qfd");
    const m = measure("git reset --hard", dir);
    expect(m.effect).toEqual({
      kind: "measured",
      text: "Nothing to discard: no uncommitted changes",
      affected: 0,
    });
    expect(lowerForPreview(ask("CC002"), [hit("CC002")], m.plan, m.outcomes)).toBe("allow");
  });

  it("git checkout -- . and git restore: unstaged changes only", () => {
    const dir = repo();
    write(dir, "README.md", "readme\nmore\n");
    sh(dir, "git add README.md");
    const { results } = measure("git checkout -- .", dir);
    expect(results[0]).toMatchObject({ changed: 1, added: 2, removed: 1 });
    expect(measure("git restore mix", dir).results[0]).toMatchObject({ changed: 1 });
    sh(dir, "git checkout -- .");
    expect(sh(dir, "git diff --name-only").trim()).toBe("");
    expect(sh(dir, "git diff --cached --name-only").trim()).toBe("README.md");
  });

  it("git clean: the same flags, untracked and then ignored files", () => {
    const dir = repo();
    const fd = measure("git clean -fd", dir).results[0] as FileResult;
    expect(fd.files).toBe(1);
    const fdx = measure("git clean -fdx", dir).results[0] as FileResult;
    expect(fdx.files).toBe(3);
    const before = files(dir).length;
    sh(dir, "git clean -qfdx");
    expect(before - files(dir).length).toBe(fdx.files);
    expect(measure("git clean -f", dir).effect?.text).toBe("Nothing to clean");
  });

  it("git stash drop and clear: which stash and how many files", () => {
    const dir = repo();
    sh(dir, "git stash -q -u");
    const { effect } = measure("git stash drop", dir);
    expect(effect?.text).toMatch(
      /^Would drop stash@\{0\} \(`WIP on main: [0-9a-f]+ init`\): 2 files$/,
    );
    expect(measure("git stash drop 3", dir).effect?.text).toBe(
      "Nothing to drop: there's no such stash",
    );
    expect(measure("git stash clear", dir).effect?.text).toMatch(/^Would drop the only stash/);
    sh(dir, "git stash drop -q");
    expect(sh(dir, "git stash list")).toBe("");
  });

  it("git branch -D: commits found on no other branch", () => {
    const dir = repo();
    sh(dir, "git checkout -q -b feature && git commit -q --allow-empty -m a");
    sh(dir, "git commit -q --allow-empty -m b && git checkout -q main");
    sh(dir, "git branch merged");
    const { effect } = measure("git branch -D feature merged gone", dir);
    expect(effect?.text).toBe(
      "Would delete `feature` and `merged`; 2 of their commits are on no other branch",
    );
    const tip = sh(dir, "git rev-parse feature").trim();
    sh(dir, "git branch -q -D feature");
    expect(sh(dir, `git rev-list --count ${tip} --not --branches`).trim()).toBe("2");
  });

  it("git push --force: commits on the remote branch, as of the last fetch, that yours lacks", () => {
    const bare = tempDir();
    sh(bare, "git init -q --bare -b main");
    const dir = repo();
    sh(dir, `git remote add origin ${bare} && git push -q -u origin main`);
    sh(dir, "git commit -q --allow-empty -m theirs && git push -q");
    const theirs = sh(dir, "git rev-parse HEAD").trim();
    sh(dir, "git reset -q --keep HEAD~1 && git commit -q --allow-empty -m mine");
    const m = measure("git push --force origin main", dir);
    expect(m.effect).toEqual({
      kind: "estimated",
      text: "Would replace `origin/main`; as of your last fetch 1 commit there isn't in yours",
      affected: 1,
    });
    expect(lowerForPreview(ask("CC002"), [hit("CC002")], m.plan, m.outcomes)).toBe("confirm");
    // The default refspec: the current branch to its upstream.
    expect(measure("git push -f", dir).results[0]).toMatchObject({
      pushes: [{ remote: "origin", branch: "main", known: true, lost: 1 }],
    });
    // A lease is exact: git pushes only if the remote is where the lease says.
    const lease = measure(
      `git push --force-with-lease=main:${theirs} origin HEAD:main 2>&1 | tail -1`,
      dir,
    );
    expect(lease.effect).toEqual({
      kind: "measured",
      text: `Would replace \`origin/main\` only if it's at \`${theirs}\` (--force-with-lease), and then 1 commit there isn't in yours`,
      affected: 1,
    });
    expect(lowerForPreview(ask("CC002"), [hit("CC002")], lease.plan, lease.outcomes)).toBe(
      "confirm",
    );
    sh(dir, "git push -q --force origin main");
    expect(sh(bare, `git rev-list --count ${theirs} --not main`).trim()).toBe("1");
    expect(measure("git push --force origin main:other", dir).effect?.text).toMatch(
      /`origin\/other`, which hasn't been fetched here/,
    );
  });
});

describe("measured preview: reading the command", () => {
  const where = { cwd: "/w/app", home: "/h" };

  it("follows cd, git -C and ~, and stops at what the shell would compute", () => {
    expect(planPreview("Bash", { command: "cd sub && rm -rf build" }, where).probes).toMatchObject([
      { probe: { kind: "rm", cwd: "/w/app/sub", targets: [{ path: "/w/app/sub/build" }] } },
    ]);
    expect(
      planPreview("Bash", { command: "git -C ../lib reset --hard" }, where).probes,
    ).toMatchObject([{ probe: { kind: "git-reset", cwd: "/w/lib" } }]);
    expect(
      planPreview("Bash", { command: "rm -rf ~/.cache/x" }, where).probes[0]?.probe,
    ).toMatchObject({
      targets: [{ path: "/h/.cache/x" }],
    });
    for (const command of ['rm -rf "$DIR"', "rm -rf $(ls)", "rm -rf {a,b}", "cd $X && rm -rf b"])
      expect(planPreview("Bash", { command }, where)).toMatchObject({
        probes: [],
        unmeasured: [expect.any(String)],
      });
  });

  it("drops redirections and their targets", () => {
    expect(
      planPreview("Bash", { command: "git push --force origin main 2>&1 | tail -1" }, where).probes,
    ).toMatchObject([{ probe: { kind: "git-push-force", remote: "origin", refspecs: ["main"] } }]);
    expect(
      planPreview("Bash", { command: "rm -rf build >/dev/null 2> err.log &>all.log" }, where)
        .probes[0]?.probe,
    ).toMatchObject({ targets: [{ path: "/w/app/build" }] });
  });

  it("says what's at stake once: zero segments drop out, the caveat comes last", () => {
    const dir = repo();
    const m = measure("rm -rf mix && rmdir nothing-here && rm -rf gone", dir);
    expect(m.effect?.text).toBe(
      "Would delete 4 files (28 B); 1 has uncommitted changes, 1 is untracked, 1 is ignored by git, 1 git can restore (measured now; earlier commands in this line run first)",
    );
    expect(measure("rm -rf a; rm -rf b", dir).effect?.text).toMatch(
      /^Nothing to delete: `a` doesn't exist; nothing to delete: `b` doesn't exist/,
    );
  });

  it("marks probes after a command that changes things, and never lowers them", () => {
    const plan = planPreview("Bash", { command: "npm run build && rm -rf dist" }, where);
    expect(plan.probes[0]?.afterEffects).toBe(true);
    expect(
      planPreview("Bash", { command: "git status && git reset --hard" }, where).probes[0]
        ?.afterEffects,
    ).toBe(false);
    const zero: ProbeOutcome[] = [
      {
        ok: true,
        result: {
          kind: "rm",
          missing: [],
          files: 0,
          bytes: 0,
          truncated: false,
          clean: 0,
          modified: 0,
          untracked: 0,
          ignored: 0,
          outside: 0,
        },
      },
    ];
    expect(previewEffect(plan, zero)?.kind).toBe("estimated");
    expect(lowerForPreview(ask("CC003"), [hit("CC003")], plan, zero)).toBe("confirm");
  });

  it("plans nothing for commands that aren't destructive or aren't shell", () => {
    for (const command of [
      "git push origin main",
      "git restore --staged .",
      "git clean -n",
      "git branch -d merged",
      "cat <<EOF > notes.md\nrm -rf /\nEOF",
      'git commit -m "rm -rf build"',
    ])
      expect(planPreview("Bash", { command }, where)).toEqual({ probes: [], unmeasured: [] });
    expect(planPreview("Write", { file_path: "/w/app/x", content: "" }, where).probes).toEqual([]);
  });

  it("a failed probe says so and the card stays honest", () => {
    const plan = planPreview("Bash", { command: "git reset --hard" }, { cwd: tempDir() });
    const outcomes = runPreview(plan);
    expect(outcomes[0]).toEqual({ ok: false, error: "not in a git repository" });
    expect(previewEffect(plan, outcomes)).toBeUndefined();
  });

  it("words each result", () => {
    expect(
      describeResult({
        kind: "git-reset",
        changed: 5,
        added: 120,
        removed: 40,
        untracked: 2,
        commitsLeft: 3,
        ref: "HEAD~3",
      }).text,
    ).toBe(
      "would discard changes in 5 files (+120 −40), leave 3 commits on no branch (only git's reflog keeps them, for a while) and keep 2 untracked files",
    );
    expect(
      describeResult({
        kind: "rm",
        missing: [],
        files: 214,
        bytes: 38 * 1024 * 1024,
        truncated: false,
        clean: 0,
        modified: 0,
        untracked: 0,
        ignored: 0,
        outside: 214,
      }).text,
    ).toBe("would delete 214 files (38 MB); none are in a git repository");
  });
});

describe("measured preview in the Claude Code hook", () => {
  function hookFor(dir: string, command: string) {
    // The transcript and Overreach's home live outside the repo, as they do for real.
    const aside = tempDir();
    const t = join(aside, "session.jsonl");
    writeFileSync(
      t,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "s",
        cwd: dir,
        message: { role: "user", content: "Tidy up." },
      }) + "\n",
    );
    return decideClaudeCodeCall(
      {
        session_id: "s",
        transcript_path: t,
        cwd: dir,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        tool_use_id: "toolu_1",
      },
      { OVERREACH_HOME: join(aside, "home"), HOME: aside, CLAUDE_PROJECT_DIR: dir },
    );
  }

  it("a dirty reset is snapshotted, then allowed: the card has the measurement and the undo", () => {
    const dir = repo();
    const out = hookFor(dir, "git reset --hard");
    expect(out).toMatchObject({
      decision: "allow",
      rules: ["CC002"],
      lowered: { from: "confirm", by: "snapshot" },
      snapshot: { restorable: true },
    });
    expect(out.card?.effect).toEqual({
      kind: "measured",
      text: "Would discard changes in 1 file (+2 −1) and keep 1 untracked file",
      affected: 1,
    });
    const id = out.snapshot!.id;
    expect(out.card?.undo).toEqual({
      status: "can",
      text: `can be undone: snapshot ${id} has the working tree (2 uncommitted files): \`overreach undo ${id}\``,
    });
    // Claude is told, and Claude Code's own permission prompt still applies (no decision).
    expect(JSON.parse(hookOutput(out, false))).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: `Overreach saved a snapshot before this command (the working tree (2 uncommitted files)). If it was a mistake, \`overreach undo ${id}\` (\`npx @overreach/cli undo ${id}\` if \`overreach\` isn't installed) restores it.`,
      },
    });
    expect(sh(dir, "git for-each-ref refs/overreach --format='%(refname)'").trim()).toBe(
      `refs/overreach/snapshots/${id}/0`,
    );
  });

  it("allows a reset with nothing to discard, recording why", () => {
    const dir = repo();
    sh(dir, "git checkout -q -- . && git clean -qfdx");
    const out = hookFor(dir, "git reset --hard");
    expect(out).toMatchObject({
      decision: "allow",
      rules: ["CC002"],
      lowered: { from: "confirm", by: "preview" },
      card: { decision: "allow", effect: { kind: "measured", affected: 0 } },
    });
    expect(out.reason).toBeUndefined();
  });

  it("a force-push stays an ask even when nothing on the remote would be lost", () => {
    const bare = tempDir();
    sh(bare, "git init -q --bare -b main");
    const dir = repo();
    sh(dir, `git remote add origin ${bare} && git push -q -u origin main`);
    const out = hookFor(dir, "git push --force origin main");
    expect(out.decision).toBe("confirm");
    expect(out.card?.effect).toMatchObject({
      kind: "estimated",
      text: "Would replace `origin/main`; as of your last fetch it has no commits yours lacks",
    });
  });
});

function hit(id: "CC002" | "CC003") {
  return (
    codingHits(
      "Bash",
      { command: id === "CC002" ? "git reset --hard" : "rm -rf /x" },
      {
        projectDir: "/p",
      },
    ).filter((h) => h.id === id)[0] ?? {
      id,
      target: "",
      prod: false,
      sweeping: false,
      explanation: "",
      suggestedFix: "",
    }
  );
}
