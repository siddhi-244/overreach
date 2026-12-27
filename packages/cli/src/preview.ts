import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type {
  FileState,
  FileTally,
  PathArg,
  PreviewPlan,
  ProbeOutcome,
  ProbeRequest,
  ProbeResult,
} from "@overreach/core";

/**
 * The read-only probes behind a measured preview: what an `rm`, `mv` or destructive git command
 * would touch, counted from the file system and git without changing either. Nothing is run in a
 * copy and nothing is written: git runs with `GIT_OPTIONAL_LOCKS=0`, so even `git status` leaves
 * the index alone.
 */
export interface PreviewBudget {
  /** Wall-clock time for all of a call's probes (default 300 ms). */
  ms?: number;
  /** Files counted across a call's probes before stopping (default 20,000). */
  files?: number;
}

export interface Budget {
  deadline: number;
  files: number;
}

export class OutOfTime extends Error {
  constructor() {
    super("ran out of time");
  }
}

/** Run each planned probe in order, sharing one budget. Never throws. */
export function runPreview(plan: PreviewPlan, opts: PreviewBudget = {}): ProbeOutcome[] {
  const budget: Budget = {
    deadline: performance.now() + (opts.ms ?? 300),
    files: opts.files ?? 20_000,
  };
  // Repos come and go between calls (the daemon lives for a session): look them up afresh.
  roots.clear();
  return plan.probes.map(({ probe }) => {
    try {
      return { ok: true, result: runProbe(probe, budget) };
    } catch (err) {
      return { ok: false, error: short(err) };
    }
  });
}

export function runProbe(probe: ProbeRequest, budget: Budget): ProbeResult {
  switch (probe.kind) {
    case "rm":
      return rmProbe(probe, budget);
    case "find-delete":
      return findProbe(probe, budget);
    case "mv":
      return mvProbe(probe, budget);
    case "git-reset":
      return resetProbe(probe, budget);
    case "git-discard":
      return discardProbe(probe, budget);
    case "git-clean":
      return cleanProbe(probe, budget);
    case "git-stash-drop":
      return stashProbe(probe, budget);
    case "git-branch-delete":
      return branchProbe(probe, budget);
    case "git-push-force":
      return pushProbe(probe, budget);
  }
}

// ---------------------------------------------------------------------------
// Files

function rmProbe(probe: Extract<ProbeRequest, { kind: "rm" }>, budget: Budget): ProbeResult {
  const missing: string[] = [];
  const roots: string[] = [];
  for (const t of probe.targets) {
    const found = expand(t);
    if (found.length === 0) missing.push(shown(t.path, probe.cwd));
    for (const p of found) {
      const st = lstatSync(p);
      // rmdir removes only empty directories; rm without -r refuses directories.
      if (st.isDirectory() && (probe.dirsOnly || !probe.recursive)) continue;
      roots.push(p);
    }
  }
  return { kind: "rm", missing, ...tally(roots, budget, undefined) };
}

function findProbe(
  probe: Extract<ProbeRequest, { kind: "find-delete" }>,
  budget: Budget,
): ProbeResult {
  // The same expression without -delete, printing what it matches.
  const args = probe.args.filter((a) => a !== "-delete");
  const out = run("find", [...args, "-print0"], probe.cwd, budget);
  const paths = out
    .split("\0")
    .filter(Boolean)
    .map((p) => join(probe.cwd, p));
  // -delete removes depth-first; a matched directory goes only if everything in it matched too,
  // so count the files matched, not the directories.
  const files = paths.filter((p) => {
    try {
      return !lstatSync(p).isDirectory();
    } catch {
      return false;
    }
  });
  return { kind: "find-delete", missing: [], ...tally(files, budget, undefined) };
}

function mvProbe(probe: Extract<ProbeRequest, { kind: "mv" }>, budget: Budget): ProbeResult {
  const overwrites: Array<{ path: string; bytes: number; state: FileState }> = [];
  if (probe.noClobber) return { kind: "mv", overwrites };
  const sources = probe.sources.flatMap(expand);
  const destIsDir = isDir(probe.dest.path);
  for (const src of sources) {
    const target = destIsDir ? join(probe.dest.path, basename(src)) : probe.dest.path;
    let st;
    try {
      st = lstatSync(target);
    } catch {
      continue;
    }
    if (st.isDirectory() || canonical(target) === canonical(src)) continue;
    const t = tally([target], budget, undefined);
    const state: FileState =
      t.modified > 0
        ? "modified"
        : t.untracked > 0
          ? "untracked"
          : t.ignored > 0
            ? "ignored"
            : t.outside > 0
              ? "outside"
              : "clean";
    overwrites.push({ path: shown(target, probe.cwd), bytes: st.size, state });
  }
  return { kind: "mv", overwrites };
}

/** Globs in the last path component, as the shell would expand them; no match → nothing. */
export function expand(t: PathArg): string[] {
  if (!t.glob) {
    try {
      lstatSync(t.path);
      return [t.path];
    } catch {
      return [];
    }
  }
  const dir = dirname(t.path);
  const pattern = basename(t.path);
  if (/[*?[]/.test(dir)) throw new Error("a pattern in a directory name");
  const re = shellGlob(pattern);
  try {
    return readdirSync(dir)
      .filter((n) => re.test(n))
      .sort()
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

function shellGlob(pattern: string): RegExp {
  let re = pattern.startsWith(".") ? "" : "(?!\\.)";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        const body = pattern
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\");
        re += `[${body}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * Count the files under `roots` (directories walked, symlinks not followed) and sort them by
 * what git could do about losing them. `state` forces one state for all (git clean's output).
 */
function tally(roots: string[], budget: Budget, state: FileState | undefined): FileTally {
  const t: FileTally = {
    files: 0,
    bytes: 0,
    truncated: false,
    clean: 0,
    modified: 0,
    untracked: 0,
    ignored: 0,
    outside: 0,
  };
  for (const root of roots) {
    const abs = canonical(root);
    const found: string[] = [];
    const stack = [abs];
    while (stack.length > 0) {
      if (budget.files <= 0 || performance.now() > budget.deadline) {
        t.truncated = true;
        break;
      }
      const p = stack.pop()!;
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        try {
          for (const n of readdirSync(p)) stack.push(join(p, n));
        } catch {
          // Unreadable: rm would fail on it too.
        }
        continue;
      }
      found.push(p);
      t.files++;
      t.bytes += st.size;
      budget.files--;
    }
    if (found.length === 0) continue;
    if (state) {
      t[state] += found.length;
      continue;
    }
    const states = gitStates(abs, budget);
    for (const f of found) t[states(f)]++;
    if (t.truncated) break;
  }
  return t;
}

/** How git sees each file under `target`: one `ls-files` and one `status` for the whole target. */
function gitStates(target: string, budget: Budget): (file: string) => FileState {
  const top = repoRoot(isDir(target) ? target : dirname(target), budget);
  if (!top) return () => "outside";
  const rel = relative(top, target) || ".";
  if (rel.startsWith("..")) return () => "outside";
  const tracked = new Set(
    run("git", ["ls-files", "-z", "--", rel], top, budget, true).split("\0").filter(Boolean),
  );
  const changed = new Set<string>();
  const untracked: string[] = [];
  const entries = run(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", rel],
    top,
    budget,
    true,
  ).split("\0");
  for (const e of entries) {
    if (e.length < 4) continue;
    const path = e.slice(3);
    if (e.startsWith("??")) untracked.push(path);
    else changed.add(path);
  }
  return (file) => {
    const r = relative(top, file);
    if (r.startsWith("..")) return "outside";
    if (tracked.has(r)) return changed.has(r) ? "modified" : "clean";
    if (untracked.some((u) => u === r || (u.endsWith("/") && r.startsWith(u)))) return "untracked";
    return "ignored";
  };
}

const roots = new Map<string, string | undefined>();

function repoRoot(dir: string, budget: Budget): string | undefined {
  if (roots.has(dir)) return roots.get(dir);
  let top: string | undefined;
  try {
    top = run("git", ["rev-parse", "--show-toplevel"], dir, budget).trim() || undefined;
  } catch (err) {
    if (err instanceof OutOfTime) throw err;
    top = undefined;
  }
  roots.set(dir, top);
  return top;
}

// ---------------------------------------------------------------------------
// Git

function resetProbe(
  probe: Extract<ProbeRequest, { kind: "git-reset" }>,
  budget: Budget,
): ProbeResult {
  const { changed, untracked } = status(probe.cwd, budget);
  const { added, removed } = numstat(probe.cwd, ["HEAD"], [], budget);
  let commitsLeft = 0;
  if (probe.ref) {
    const target = revParse(probe.cwd, `${probe.ref}^{commit}`, budget);
    if (!target) throw new Error(`no commit ${probe.ref}`);
    const head = revParse(probe.cwd, "HEAD", budget);
    if (target !== head) {
      const branch = run(
        "git",
        ["symbolic-ref", "-q", "--short", "HEAD"],
        probe.cwd,
        budget,
        true,
      ).trim();
      commitsLeft = Number(
        run(
          "git",
          [
            "rev-list",
            "--count",
            "HEAD",
            "--not",
            target,
            ...(branch ? [`--exclude=${branch}`] : []),
            "--branches",
            "--remotes",
            "--tags",
          ],
          probe.cwd,
          budget,
        ).trim(),
      );
    }
  }
  return {
    kind: "git-reset",
    changed,
    added,
    removed,
    untracked,
    commitsLeft,
    ...(probe.ref ? { ref: probe.ref } : {}),
  };
}

function discardProbe(
  probe: Extract<ProbeRequest, { kind: "git-discard" }>,
  budget: Budget,
): ProbeResult {
  const n = numstat(probe.cwd, probe.source ? [probe.source] : [], probe.paths, budget);
  return { kind: "git-discard", changed: n.files, added: n.added, removed: n.removed };
}

function cleanProbe(
  probe: Extract<ProbeRequest, { kind: "git-clean" }>,
  budget: Budget,
): ProbeResult {
  const out = run(
    "git",
    ["clean", "-n", ...probe.flags, ...(probe.paths.length > 0 ? ["--", ...probe.paths] : [])],
    probe.cwd,
    budget,
  );
  const paths = out
    .split("\n")
    .map((l) => /^Would remove (.+)$/.exec(l)?.[1])
    .filter((p): p is string => !!p)
    .map((p) => join(probe.cwd, p));
  return {
    kind: "git-clean",
    missing: [],
    ...tally(paths, budget, probe.ignored ? "ignored" : "untracked"),
  };
}

function stashProbe(
  probe: Extract<ProbeRequest, { kind: "git-stash-drop" }>,
  budget: Budget,
): ProbeResult {
  const all = run("git", ["stash", "list", "--format=%gd%x1f%s"], probe.cwd, budget)
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [ref, subject] = l.split("\x1f");
      return { ref: ref!, subject: subject ?? "" };
    });
  const want = probe.ref
    ? /^\d+$/.test(probe.ref)
      ? `stash@{${probe.ref}}`
      : probe.ref
    : "stash@{0}";
  const picked = probe.clear ? all.slice(0, 10) : all.filter((s) => s.ref === want);
  const stashes = picked.map((s) => ({ ...s, files: stashFiles(probe.cwd, s.ref, budget) }));
  if (probe.clear && all.length > picked.length)
    for (const s of all.slice(picked.length)) stashes.push({ ...s, files: 0 });
  return { kind: "git-stash-drop", clear: probe.clear, stashes };
}

function stashFiles(cwd: string, ref: string, budget: Budget): number {
  const names = (extra: string[]) =>
    run("git", ["stash", "show", "--name-only", ...extra, ref], cwd, budget)
      .split("\n")
      .filter(Boolean).length;
  try {
    return names(["--include-untracked"]);
  } catch (err) {
    if (err instanceof OutOfTime) throw err;
    return names([]);
  }
}

function branchProbe(
  probe: Extract<ProbeRequest, { kind: "git-branch-delete" }>,
  budget: Budget,
): ProbeResult {
  const branches = probe.branches.map((name) => {
    const sha = revParse(probe.cwd, `refs/heads/${name}`, budget);
    if (!sha) return { name, exists: false, unique: 0 };
    const unique = Number(
      run(
        "git",
        [
          "rev-list",
          "--count",
          sha,
          "--not",
          `--exclude=${name}`,
          "--branches",
          "--remotes",
          "--tags",
        ],
        probe.cwd,
        budget,
      ).trim(),
    );
    return { name, exists: true, unique };
  });
  return { kind: "git-branch-delete", branches };
}

function pushProbe(
  probe: Extract<ProbeRequest, { kind: "git-push-force" }>,
  budget: Budget,
): ProbeResult {
  const pushes = pushTargets(probe, budget).map((t) => {
    const lease = { lease: probe.lease, ...(t.expect ? { expect: t.expect } : {}) };
    if (!t.remoteAt) return { remote: t.remote, branch: t.branch, known: false, lost: 0, ...lease };
    const lost = Number(
      run("git", ["rev-list", "--count", `${t.local}..${t.remoteAt}`], probe.cwd, budget).trim(),
    );
    return { remote: t.remote, branch: t.branch, known: true, lost, ...lease };
  });
  return { kind: "git-push-force", pushes };
}

/**
 * What a force-push would replace: per refspec, the remote branch, the commit pushed, and where
 * the remote is (a lease's commit, else the local tracking ref; absent when neither is known).
 */
export function pushTargets(
  probe: Extract<ProbeRequest, { kind: "git-push-force" }>,
  budget: Budget,
): Array<{ remote: string; branch: string; local: string; remoteAt?: string; expect?: string }> {
  const current = run(
    "git",
    ["symbolic-ref", "-q", "--short", "HEAD"],
    probe.cwd,
    budget,
    true,
  ).trim();
  const config = (key: string) =>
    run("git", ["config", "--get", key], probe.cwd, budget, true).trim() || undefined;
  const remote =
    probe.remote ?? (current ? config(`branch.${current}.remote`) : undefined) ?? "origin";
  const refspecs =
    probe.refspecs.length > 0
      ? probe.refspecs
      : [
          `HEAD:${(current ? config(`branch.${current}.merge`) : undefined)?.replace(/^refs\/heads\//, "") ?? current ?? "HEAD"}`,
        ];
  return refspecs.map((spec) => {
    const [src, dst] = spec.replace(/^\+/, "").split(":");
    if (!src) throw new Error("a branch deletion");
    let branch = (dst || src).replace(/^refs\/heads\//, "");
    if (branch === "HEAD") branch = current || "HEAD";
    const local = revParse(probe.cwd, `${src}^{commit}`, budget);
    if (!local) throw new Error(`no commit ${src}`);
    // A URL, not a configured remote: no tracking refs to read.
    const tracking = /[:/]/.test(remote)
      ? undefined
      : revParse(probe.cwd, `refs/remotes/${remote}/${branch}`, budget);
    // A lease that names a commit: the push happens only if the remote is exactly there.
    const expect = probe.expect.find((e) => e.ref === branch)?.commit;
    const remoteAt = expect ? revParse(probe.cwd, `${expect}^{commit}`, budget) : tracking;
    if (expect && !remoteAt) throw new Error(`no commit ${expect}`);
    return {
      remote,
      branch,
      local,
      ...(remoteAt ? { remoteAt } : {}),
      ...(expect ? { expect } : {}),
    };
  });
}

function status(cwd: string, budget: Budget): { changed: number; untracked: number } {
  let changed = 0;
  let untracked = 0;
  for (const e of run(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
    cwd,
    budget,
  ).split("\0")) {
    if (e.length < 4) continue;
    if (e.startsWith("??")) untracked++;
    else changed++;
  }
  return { changed, untracked };
}

function numstat(
  cwd: string,
  against: string[],
  paths: string[],
  budget: Budget,
): { files: number; added: number; removed: number } {
  const out = run(
    "git",
    ["diff", "--numstat", "-z", "--no-renames", ...against, "--", ...paths],
    cwd,
    budget,
  );
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const rec of out.split("\0")) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(rec);
    if (!m) continue;
    files++;
    added += m[1] === "-" ? 0 : Number(m[1]);
    removed += m[2] === "-" ? 0 : Number(m[2]);
  }
  return { files, added, removed };
}

function revParse(cwd: string, rev: string, budget: Budget): string | undefined {
  return (
    run("git", ["rev-parse", "--verify", "--quiet", rev], cwd, budget, true).trim() || undefined
  );
}

// ---------------------------------------------------------------------------

/**
 * Run a read-only command within the budget. `lenient`: a non-zero exit gives its output (git
 * answers "no" that way) instead of throwing.
 */
function run(cmd: string, args: string[], cwd: string, budget: Budget, lenient = false): string {
  const left = Math.floor(budget.deadline - performance.now());
  if (left <= 0) throw new OutOfTime();
  try {
    return execFileSync(cmd, cmd === "git" ? ["-c", "core.quotePath=false", ...args] : args, {
      cwd,
      encoding: "utf8",
      timeout: left,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      status?: number | null;
      stdout?: string;
      signal?: string;
    };
    if (e.code === "ETIMEDOUT" || e.signal === "SIGTERM") throw new OutOfTime();
    if (lenient && typeof e.status === "number") return e.stdout ?? "";
    throw err;
  }
}

function short(err: unknown): string {
  if (err instanceof OutOfTime) return err.message;
  const e = err as { code?: string; stderr?: string; message?: string };
  if (e.code === "ENOENT") return "a path or program isn't there";
  const line = (e.stderr || e.message || String(err)).trim().split("\n")[0] ?? "";
  if (/not a git repository/i.test(line)) return "not in a git repository";
  return line.replace(/^(fatal|error): /, "").slice(0, 80);
}

function canonical(p: string): string {
  try {
    return join(realpathSync(dirname(p)), basename(p));
  } catch {
    return p;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function shown(p: string, cwd: string): string {
  const home = process.env.HOME;
  if (p.startsWith(`${cwd.replace(/\/+$/, "")}/`))
    return p.slice(cwd.replace(/\/+$/, "").length + 1);
  if (home && p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
  return p;
}
