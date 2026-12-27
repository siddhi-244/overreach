import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import {
  projectKey,
  SNAPSHOT_LIMITS,
  SNAPSHOT_REF_PREFIX,
  SNAPSHOT_RETENTION,
  SnapshotMetaSchema,
  snapshotId,
  type PlannedProbe,
  type ProbeRequest,
  type SnapshotEntry,
  type SnapshotMeta,
} from "@overreach/core";
import { expand, OutOfTime, pushTargets } from "./preview.js";

/**
 * Taking, listing, restoring and pruning snapshots (see `@overreach/core`'s snapshot module for
 * what's covered and where it's kept). Taking one is synchronous and bounded (500 ms, 100 MB,
 * 20,000 files): the hook waits for it before it answers, and anything that fails or runs over
 * leaves no snapshot behind, so the decision stands as it was.
 */
type Env = Record<string, string | undefined>;

export interface SnapshotContext {
  projectDir: string;
  cwd: string;
  tool: string;
  command: string;
  sessionId?: string;
  env?: Env;
  now?: Date;
  limits?: Partial<{ bytes: number; files: number; ms: number }>;
}

export type TakeResult = { ok: true; meta: SnapshotMeta } | { ok: false; error: string };

/** `$OVERREACH_HOME/snapshots` (default `~/.overreach/snapshots`): never inside a repo. */
export function snapshotsRoot(env: Env = process.env): string {
  return join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), "snapshots");
}

export function snapshotDir(
  meta: Pick<SnapshotMeta, "project" | "id">,
  env: Env = process.env,
): string {
  return join(snapshotsRoot(env), projectKey(meta.project), meta.id);
}

class Over extends Error {}

interface Taking {
  id: string;
  dir: string;
  deadline: number;
  files: number;
  bytes: number;
  limits: { bytes: number; files: number; ms: number };
  refs: Array<{ repo: string; ref: string }>;
}

/**
 * Save what the covered segments would destroy. All or nothing: on any failure the refs and files
 * written so far are removed. An empty result (nothing there to save) is `ok` with no entries,
 * and nothing is kept.
 */
export function takeSnapshot(probes: readonly PlannedProbe[], ctx: SnapshotContext): TakeResult {
  const now = ctx.now ?? new Date();
  const limits = { ...SNAPSHOT_LIMITS, ...ctx.limits };
  const id = snapshotId(now, randomBytes(2).toString("hex"));
  const dir = join(snapshotsRoot(ctx.env), projectKey(ctx.projectDir), id);
  const t: Taking = {
    id,
    dir,
    deadline: performance.now() + limits.ms,
    files: 0,
    bytes: 0,
    limits,
    refs: [],
  };
  const entries: SnapshotEntry[] = [];
  try {
    probes.forEach((p, n) => entries.push(...take(p.probe, n, t, ctx)));
    const meta: SnapshotMeta = {
      version: 1,
      id,
      createdAt: now.toISOString(),
      project: ctx.projectDir,
      cwd: ctx.cwd,
      tool: ctx.tool,
      command: ctx.command.slice(0, 2000),
      ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      entries,
      files: t.files,
      bytes: t.bytes,
    };
    if (entries.length === 0) {
      rmSync(dir, { recursive: true, force: true });
      return { ok: true, meta };
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
    return { ok: true, meta };
  } catch (err) {
    for (const r of t.refs) {
      try {
        git(r.repo, ["update-ref", "-d", r.ref]);
      } catch {
        // Best effort: an orphan ref under refs/overreach is pruned later.
      }
    }
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: reason(err) };
  }
}

function take(probe: ProbeRequest, n: number, t: Taking, ctx: SnapshotContext): SnapshotEntry[] {
  switch (probe.kind) {
    case "git-reset":
    case "git-discard":
    case "git-clean":
      return [worktree(probe, n, t, ctx.command)];
    case "git-stash-drop":
      return stashes(probe, n, t);
    case "git-branch-delete":
      return branches(probe, n, t);
    case "git-push-force":
      return remotes(probe, n, t);
    case "rm":
      return files(removalRoots(probe), n, t, ctx.projectDir, new Map());
    case "mv":
      return moved(probe, n, t, ctx.projectDir);
    case "find-delete":
      throw new Error("find -delete isn't snapshotted");
  }
}

// ---------------------------------------------------------------------------
// Git

const IDENTITY = {
  GIT_AUTHOR_NAME: "Overreach",
  GIT_AUTHOR_EMAIL: "overreach@localhost",
  GIT_COMMITTER_NAME: "Overreach",
  GIT_COMMITTER_EMAIL: "overreach@localhost",
};

function worktree(
  probe: Extract<ProbeRequest, { kind: "git-reset" | "git-discard" | "git-clean" }>,
  n: number,
  t: Taking,
  command: string,
): SnapshotEntry {
  const g = (args: string[], env: Env = {}, input?: string) =>
    git(probe.cwd, args, env, input, t.deadline);
  const top = g(["rev-parse", "--show-toplevel"]).trim();
  const prefix = g(["rev-parse", "--show-prefix"]).trim();
  const head = g(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {}, undefined).trim();
  const paths = probe.kind === "git-reset" ? [] : probe.paths;
  const scope =
    paths.length === 0
      ? [probe.kind === "git-reset" ? "." : toTop(prefix, ".")]
      : paths.map((p) => toTop(prefix, p));
  const at = (args: string[], env: Env = {}, input?: string) =>
    git(top, args, env, input, t.deadline);

  // Everything is staged into a copy of the index: the real one is never touched.
  const real = join(probe.cwd, g(["rev-parse", "--git-path", "index"]).trim());
  const tmp = join(tmpdir(), `overreach-index-${t.id}-${n}`);
  if (existsSync(real)) copyFileSync(real, tmp);
  const env = { GIT_INDEX_FILE: tmp, ...IDENTITY };
  try {
    const indexTree = at(["write-tree"], env).trim();
    // What would be saved: changed and untracked files (and, for clean -x, ignored ones).
    let saved: string[];
    if (probe.kind === "git-clean") {
      const out = g([
        "clean",
        "-n",
        ...probe.flags,
        ...(probe.paths.length ? ["--", ...probe.paths] : []),
      ]);
      saved = out
        .split("\n")
        .map((l) => /^Would remove (.+)$/.exec(l)?.[1])
        .filter((p): p is string => !!p)
        .map((p) => toTop(prefix, p));
    } else {
      saved = at(
        ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", ...scope],
        { GIT_OPTIONAL_LOCKS: "0" },
      )
        .split("\0")
        .filter((e) => e.length > 3)
        .map((e) => e.slice(3));
    }
    let fileCount = 0;
    let byteCount = 0;
    const modes: Record<string, number> = {};
    for (const rel of saved)
      walk(join(top, rel), t, (p, st) => {
        fileCount++;
        byteCount += st.size;
        if (st.isFile()) modes[relative(top, p)] = st.mode & 0o7777;
      });

    at(["add", "-u", "--", ...scope], env);
    const trackedTree = at(["write-tree"], env).trim();
    if (probe.kind === "git-clean") {
      // Exactly what clean would delete, ignored files included.
      if (saved.length > 0)
        at(
          ["add", "-f", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
          env,
          saved.join("\0"),
        );
    } else at(["add", "-A", "--", ...scope], env);
    const tree = at(["write-tree"], env).trim();

    const treeOf = (rev: string) => at(["rev-parse", "--verify", `${rev}^{tree}`]).trim();
    const empty = () => at(["mktree"], {}, "").trim();
    let afterTree: string;
    let afterHead: string | undefined;
    if (probe.kind === "git-reset") {
      afterHead = probe.ref
        ? at(["rev-parse", "--verify", `${probe.ref}^{commit}`]).trim()
        : head || undefined;
      afterTree = afterHead ? treeOf(afterHead) : empty();
    } else if (probe.kind === "git-discard")
      afterTree = probe.source ? treeOf(probe.source) : indexTree;
    else afterTree = trackedTree;

    // One commit keeps every tree alive: parents are HEAD, the index, and the tracked state.
    const keep = (treeId: string, msg: string) =>
      at(["commit-tree", treeId, "-m", msg], IDENTITY).trim();
    const parents = [
      ...(head ? [head] : []),
      keep(indexTree, "overreach snapshot: index"),
      keep(afterTree, "overreach snapshot: after"),
    ];
    const commit = at(
      [
        "commit-tree",
        tree,
        ...parents.flatMap((p) => ["-p", p]),
        "-m",
        `overreach snapshot ${t.id}: ${command.slice(0, 200)}`,
      ],
      IDENTITY,
    ).trim();
    const ref = `${SNAPSHOT_REF_PREFIX}${t.id}/${n}`;
    at(["update-ref", ref, commit]);
    t.refs.push({ repo: top, ref });
    return {
      kind: "worktree",
      command:
        probe.kind === "git-reset" ? "reset" : probe.kind === "git-discard" ? "discard" : "clean",
      repo: top,
      ref,
      commit,
      tree,
      indexTree,
      ...(head ? { head } : {}),
      afterTree,
      ...(afterHead && afterHead !== head ? { afterHead } : {}),
      scope,
      modes,
      files: fileCount,
      bytes: byteCount,
    };
  } finally {
    rmSync(tmp, { force: true });
  }
}

function stashes(
  probe: Extract<ProbeRequest, { kind: "git-stash-drop" }>,
  n: number,
  t: Taking,
): SnapshotEntry[] {
  const top = git(probe.cwd, ["rev-parse", "--show-toplevel"], {}, undefined, t.deadline).trim();
  const all = git(top, ["stash", "list", "--format=%gd%x1f%H%x1f%s"], {}, undefined, t.deadline)
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, commit, subject] = l.split("\x1f");
      return { name: name!, commit: commit!, subject: subject ?? "" };
    });
  const want = probe.ref
    ? /^\d+$/.test(probe.ref)
      ? `stash@{${probe.ref}}`
      : probe.ref
    : "stash@{0}";
  const picked = probe.clear ? all : all.filter((s) => s.name === want);
  return picked.map((s, k) => {
    const ref = `${SNAPSHOT_REF_PREFIX}${t.id}/${n}-${k}`;
    git(top, ["update-ref", ref, s.commit], {}, undefined, t.deadline);
    t.refs.push({ repo: top, ref });
    return {
      kind: "ref",
      what: "stash",
      repo: top,
      ref,
      commit: s.commit,
      name: s.name,
      subject: s.subject,
    };
  });
}

function branches(
  probe: Extract<ProbeRequest, { kind: "git-branch-delete" }>,
  n: number,
  t: Taking,
): SnapshotEntry[] {
  const top = git(probe.cwd, ["rev-parse", "--show-toplevel"], {}, undefined, t.deadline).trim();
  const out: SnapshotEntry[] = [];
  probe.branches.forEach((name, k) => {
    const commit = git(
      top,
      ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`],
      {},
      undefined,
      t.deadline,
    ).trim();
    if (!commit) return;
    const ref = `${SNAPSHOT_REF_PREFIX}${t.id}/${n}-${k}`;
    git(top, ["update-ref", ref, commit], {}, undefined, t.deadline);
    t.refs.push({ repo: top, ref });
    out.push({ kind: "ref", what: "branch", repo: top, ref, commit, name });
  });
  return out;
}

function remotes(
  probe: Extract<ProbeRequest, { kind: "git-push-force" }>,
  n: number,
  t: Taking,
): SnapshotEntry[] {
  const top = git(probe.cwd, ["rev-parse", "--show-toplevel"], {}, undefined, t.deadline).trim();
  const out: SnapshotEntry[] = [];
  pushTargets(probe, { deadline: t.deadline, files: 0 }).forEach((p, k) => {
    if (!p.remoteAt) return;
    const ref = `${SNAPSHOT_REF_PREFIX}${t.id}/${n}-${k}`;
    git(top, ["update-ref", ref, p.remoteAt], {}, undefined, t.deadline);
    t.refs.push({ repo: top, ref });
    out.push({
      kind: "remote",
      repo: top,
      ref,
      remote: p.remote,
      branch: p.branch,
      commit: p.remoteAt,
      exact: !!p.expect || probe.lease,
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Files

/** What `rm` would remove: existing targets, directories only when recursive. */
function removalRoots(probe: Extract<ProbeRequest, { kind: "rm" }>): string[] {
  return probe.targets.flatMap(expand).filter((p) => {
    const dir = lstatSync(p).isDirectory();
    return !dir || (probe.recursive && !probe.dirsOnly);
  });
}

/** `mv` over existing files: the files overwritten, and the moved files (they leave their place). */
function moved(
  probe: Extract<ProbeRequest, { kind: "mv" }>,
  n: number,
  t: Taking,
  projectDir: string,
): SnapshotEntry[] {
  if (probe.noClobber) return [];
  let destIsDir = false;
  try {
    destIsDir = statSync(probe.dest.path).isDirectory();
  } catch {
    // Not there: a rename.
  }
  const roots: string[] = [];
  const after = new Map<string, { sha256: string; size: number }>();
  for (const src of probe.sources.flatMap(expand)) {
    const target = destIsDir ? join(probe.dest.path, posix.basename(src)) : probe.dest.path;
    let st;
    try {
      st = lstatSync(target);
    } catch {
      continue;
    }
    const s = lstatSync(src);
    if (st.isDirectory() || !s.isFile() || target === src) continue;
    after.set(target, { sha256: sha256File(src), size: s.size });
    roots.push(target, src);
  }
  return roots.length === 0 ? [] : files(roots, n, t, projectDir, after);
}

function files(
  roots: string[],
  n: number,
  t: Taking,
  projectDir: string,
  after: Map<string, { sha256: string; size: number }>,
): SnapshotEntry[] {
  if (roots.length === 0) return [];
  const items: Extract<SnapshotEntry, { kind: "files" }>["items"] = [];
  let fileCount = 0;
  let byteCount = 0;
  for (const root of roots)
    walk(
      root,
      t,
      (path, st) => {
        const rel = relative(projectDir, path);
        if (rel.startsWith("..")) throw new Error("a path outside the project");
        const stored = join("files", String(n), rel);
        const dest = join(t.dir, stored);
        mkdirSync(dirname(dest), { recursive: true });
        if (st.isSymbolicLink()) {
          items.push({
            path,
            type: "symlink",
            mode: st.mode & 0o7777,
            size: st.size,
            mtimeMs: st.mtimeMs,
            link: readlinkSync(path),
          });
          return;
        }
        // A copy-on-write clone where the file system has them (APFS, Btrfs), else a copy.
        copyFileSync(path, dest, constants.COPYFILE_FICLONE);
        const a = after.get(path);
        items.push({
          path,
          type: "file",
          mode: st.mode & 0o7777,
          size: st.size,
          mtimeMs: st.mtimeMs,
          sha256: sha256File(dest),
          stored,
          ...(a ? { after: a } : {}),
        });
        fileCount++;
        byteCount += st.size;
      },
      (path, st) =>
        items.push({ path, type: "dir", mode: st.mode & 0o7777, size: 0, mtimeMs: st.mtimeMs }),
    );
  return [{ kind: "files", items, files: fileCount, bytes: byteCount }];
}

/** Walk files under `root` (not following symlinks), counting against the snapshot's limits. */
function walk(
  root: string,
  t: Taking,
  onFile: (path: string, st: Stats) => void,
  onDir?: (path: string, st: Stats) => void,
): void {
  const stack = [root];
  while (stack.length > 0) {
    if (performance.now() > t.deadline) throw new OutOfTime();
    const p = stack.pop()!;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      onDir?.(p, st);
      for (const name of readdirSync(p)) stack.push(join(p, name));
      continue;
    }
    t.files++;
    t.bytes += st.size;
    if (t.files > t.limits.files)
      throw new Over(`over ${t.limits.files.toLocaleString("en-US")} files`);
    if (t.bytes > t.limits.bytes)
      throw new Over(`over ${Math.round(t.limits.bytes / 1024 / 1024)} MB`);
    onFile(p, st);
  }
}

// ---------------------------------------------------------------------------
// Listing, showing, restoring, pruning

export interface StoredSnapshot {
  meta: SnapshotMeta;
  dir: string;
}

/** Every snapshot on this machine, newest first. Unreadable ones are skipped. */
export function listSnapshots(env: Env = process.env): StoredSnapshot[] {
  const root = snapshotsRoot(env);
  const out: StoredSnapshot[] = [];
  for (const project of safeList(root))
    for (const id of safeList(join(root, project))) {
      const dir = join(root, project, id);
      try {
        const meta = SnapshotMetaSchema.parse(
          JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")),
        );
        out.push({ meta, dir });
      } catch {
        // A partial or foreign directory.
      }
    }
  return out.sort(
    (a, b) =>
      b.meta.createdAt.localeCompare(a.meta.createdAt) || b.meta.id.localeCompare(a.meta.id),
  );
}

/** The snapshots of the project `cwd` is in (the deepest project that has snapshots). */
export function projectSnapshots(
  cwd: string,
  env: Env = process.env,
): { project?: string; snapshots: StoredSnapshot[] } {
  const all = listSnapshots(env);
  const projects = [...new Set(all.map((s) => s.meta.project))]
    .filter((p) => cwd === p || cwd.startsWith(`${p.replace(/\/+$/, "")}/`))
    .sort((a, b) => b.length - a.length);
  const project = projects[0];
  return project
    ? { project, snapshots: all.filter((s) => s.meta.project === project) }
    : { snapshots: [] };
}

export interface RestorePlan {
  /** Paths (or refs) that will be put back. */
  restore: string[];
  /** Already as they were. */
  same: string[];
  /** Changed since the command ran: left alone unless forced. */
  conflicts: string[];
  /** What Overreach can't do itself (push a remote branch back), and other remarks. */
  notes: string[];
  apply: () => string[];
}

/** What undoing a snapshot would do, and a function that does it. */
export function planRestore(s: StoredSnapshot, opts: { force?: boolean } = {}): RestorePlan {
  const plan: RestorePlan = { restore: [], same: [], conflicts: [], notes: [], apply: () => [] };
  const steps: Array<() => string | undefined> = [];
  for (const e of [...s.meta.entries].reverse()) {
    switch (e.kind) {
      case "worktree":
        restoreWorktree(e, s.meta.id, plan, steps, !!opts.force);
        break;
      case "ref":
        restoreRef(e, plan, steps, !!opts.force);
        break;
      case "remote":
        plan.notes.push(
          `\`${e.remote}/${e.branch}\` was at ${e.commit.slice(0, 7)}${e.exact ? "" : " as of the last fetch"}; Overreach doesn't push. To put it back: git push --force-with-lease ${e.remote} ${e.commit}:refs/heads/${e.branch}`,
        );
        break;
      case "files":
        restoreFiles(e, s.dir, plan, steps, !!opts.force);
        break;
    }
  }
  plan.apply = () => steps.map((f) => f()).filter((x): x is string => !!x);
  return plan;
}

function restoreWorktree(
  e: Extract<SnapshotEntry, { kind: "worktree" }>,
  id: string,
  plan: RestorePlan,
  steps: Array<() => string | undefined>,
  force: boolean,
): void {
  const g = (args: string[], env: Env = {}, input?: string) => git(e.repo, args, env, input);
  if (!existsSync(e.repo)) {
    plan.notes.push(`${e.repo} isn't there any more`);
    return;
  }
  const diff = g([
    "diff-tree",
    "-r",
    "-z",
    "--no-renames",
    e.afterTree,
    e.tree,
    "--",
    ...e.scope,
  ]).split("\0");
  const changes: Array<{
    path: string;
    after?: { mode: string; sha: string };
    snap?: { mode: string; sha: string };
  }> = [];
  for (let i = 0; i + 1 < diff.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) \w/.exec(diff[i]!);
    if (!m) continue;
    const zero = (sha: string) => /^0+$/.test(sha);
    changes.push({
      path: diff[i + 1]!,
      ...(zero(m[3]!) ? {} : { after: { mode: m[1]!, sha: m[3]! } }),
      ...(zero(m[4]!) ? {} : { snap: { mode: m[2]!, sha: m[4]! } }),
    });
  }
  const current = currentBlobs(
    e.repo,
    changes.map((c) => c.path),
  );
  const toWrite: string[] = [];
  const toDelete: string[] = [];
  for (const c of changes) {
    const now = current.get(c.path);
    const eq = (a?: { mode: string; sha: string }) =>
      (!a && !now) || (!!a && !!now && a.sha === now.sha && a.mode === now.mode);
    if (eq(c.snap)) plan.same.push(c.path);
    else if (eq(c.after) || force) {
      if (!eq(c.after)) plan.conflicts.push(`${c.path} (changed since; overwritten)`);
      plan.restore.push(c.path);
      (c.snap ? toWrite : toDelete).push(c.path);
    } else plan.conflicts.push(c.path);
  }
  steps.push(() => {
    if (toWrite.length > 0) {
      const tmp = join(tmpdir(), `overreach-undo-${id}-${process.pid}`);
      try {
        g(["read-tree", e.tree], { GIT_INDEX_FILE: tmp });
        g(["checkout-index", "-f", "-z", "--stdin"], { GIT_INDEX_FILE: tmp }, toWrite.join("\0"));
      } finally {
        rmSync(tmp, { force: true });
      }
      for (const p of toWrite) {
        const mode = e.modes?.[p];
        if (mode !== undefined && !lstatSync(join(e.repo, p)).isSymbolicLink())
          chmodSync(join(e.repo, p), mode);
      }
    }
    for (const p of toDelete) rmSync(join(e.repo, p), { force: true });
    return undefined;
  });
  if (e.command !== "reset") return;
  // A reset also moved HEAD (to another commit) and emptied the index: put them back when
  // they're still where the reset left them.
  steps.push(() => {
    const notes: string[] = [];
    const head = g(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).trim();
    if (e.afterHead && e.head && head === e.afterHead) {
      g(["update-ref", "-m", `overreach undo ${id}`, "HEAD", e.head, e.afterHead]);
      notes.push(`moved HEAD back to ${e.head.slice(0, 7)}`);
    }
    try {
      if (g(["write-tree"]).trim() === e.afterTree && e.indexTree !== e.afterTree) {
        g(["read-tree", e.indexTree]);
        notes.push("restored the staged changes");
      }
    } catch {
      notes.push("left the index as it is");
    }
    return notes.join("; ") || undefined;
  });
}

function restoreRef(
  e: Extract<SnapshotEntry, { kind: "ref" }>,
  plan: RestorePlan,
  steps: Array<() => string | undefined>,
  force: boolean,
): void {
  const g = (args: string[]) => git(e.repo, args);
  if (e.what === "stash") {
    const listed = g(["stash", "list", "--format=%H"]).split("\n");
    if (listed.includes(e.commit)) {
      plan.same.push(`stash ${e.subject ?? e.name}`);
      return;
    }
    plan.restore.push(`stash "${e.subject ?? e.name}"`);
    steps.push(() => {
      g(["stash", "store", "-m", e.subject ?? "restored by overreach undo", e.commit]);
      return undefined;
    });
    return;
  }
  const at = g(["rev-parse", "--verify", "--quiet", `refs/heads/${e.name}`]).trim();
  if (at === e.commit) {
    plan.same.push(`branch ${e.name}`);
    return;
  }
  if (at && !force) {
    plan.conflicts.push(`branch ${e.name} (now at ${at.slice(0, 7)})`);
    return;
  }
  plan.restore.push(`branch ${e.name} at ${e.commit.slice(0, 7)}`);
  steps.push(() => {
    g(["branch", ...(at ? ["-f"] : []), e.name, e.commit]);
    return undefined;
  });
}

function restoreFiles(
  e: Extract<SnapshotEntry, { kind: "files" }>,
  dir: string,
  plan: RestorePlan,
  steps: Array<() => string | undefined>,
  force: boolean,
): void {
  const dirs = e.items
    .filter((i) => i.type === "dir")
    .sort((a, b) => a.path.length - b.path.length);
  const writes: typeof e.items = [];
  for (const item of e.items) {
    if (item.type === "dir") continue;
    let st;
    try {
      st = lstatSync(item.path);
    } catch {
      st = undefined;
    }
    const sameNow =
      st &&
      (item.type === "symlink"
        ? st.isSymbolicLink() && readlinkSync(item.path) === item.link
        : st.isFile() && sha256File(item.path) === item.sha256);
    if (sameNow) {
      plan.same.push(item.path);
      continue;
    }
    const leftByCommand =
      !st || (!!item.after && st.isFile() && sha256File(item.path) === item.after.sha256);
    if (!leftByCommand && !force) {
      plan.conflicts.push(item.path);
      continue;
    }
    if (!leftByCommand) plan.conflicts.push(`${item.path} (changed since; overwritten)`);
    plan.restore.push(item.path);
    writes.push(item);
  }
  steps.push(() => {
    for (const d of dirs) mkdirSync(d.path, { recursive: true });
    for (const item of writes) {
      mkdirSync(dirname(item.path), { recursive: true });
      rmSync(item.path, { force: true });
      if (item.type === "symlink") symlinkSync(item.link!, item.path);
      else {
        copyFileSync(join(dir, item.stored!), item.path, constants.COPYFILE_FICLONE);
        chmodSync(item.path, item.mode);
        utimesSync(item.path, new Date(), new Date(item.mtimeMs));
      }
    }
    for (const d of [...dirs].reverse()) {
      try {
        chmodSync(d.path, d.mode);
      } catch {
        // Gone again: nothing to set.
      }
    }
    return undefined;
  });
}

/** Git's blob id and mode for each path as it is in the working tree now (absent: missing). */
function currentBlobs(repo: string, paths: string[]): Map<string, { mode: string; sha: string }> {
  const out = new Map<string, { mode: string; sha: string }>();
  const files: string[] = [];
  for (const p of paths) {
    let st;
    try {
      st = lstatSync(join(repo, p));
    } catch {
      continue;
    }
    if (st.isSymbolicLink())
      out.set(p, {
        mode: "120000",
        sha: git(repo, ["hash-object", "--stdin"], {}, readlinkSync(join(repo, p))).trim(),
      });
    else if (st.isFile()) {
      out.set(p, { mode: st.mode & 0o111 ? "100755" : "100644", sha: "" });
      files.push(p);
    }
  }
  if (files.length > 0) {
    // Through git, so clean filters (line endings, LFS) apply as they did when it was saved.
    const shas = git(repo, ["hash-object", "--stdin-paths"], {}, files.join("\n") + "\n")
      .trim()
      .split("\n");
    files.forEach((p, i) => (out.get(p)!.sha = shas[i] ?? ""));
  }
  return out;
}

/** Remove one snapshot: its refs and its files. */
export function removeSnapshot(s: StoredSnapshot): void {
  for (const e of s.meta.entries) {
    if (e.kind === "files") continue;
    try {
      if (existsSync(e.repo)) git(e.repo, ["update-ref", "-d", e.ref]);
    } catch {
      // The repo moved or the ref is gone already.
    }
  }
  rmSync(s.dir, { recursive: true, force: true });
}

/** Drop snapshots older than 7 days, then the oldest until all of them fit in 1 GB. */
export function pruneSnapshots(env: Env = process.env, now = new Date()): StoredSnapshot[] {
  const all = listSnapshots(env);
  const cutoff = now.getTime() - SNAPSHOT_RETENTION.days * 86_400_000;
  const removed: StoredSnapshot[] = [];
  let total = 0;
  for (const s of all) {
    const old = Date.parse(s.meta.createdAt) < cutoff;
    if (old || total + s.meta.bytes > SNAPSHOT_RETENTION.bytes) {
      removeSnapshot(s);
      removed.push(s);
    } else total += s.meta.bytes;
  }
  return removed;
}

// ---------------------------------------------------------------------------

function git(
  cwd: string,
  args: string[],
  env: Env = {},
  input?: string,
  deadline?: number,
): string {
  const left = deadline === undefined ? 30_000 : Math.floor(deadline - performance.now());
  if (left <= 0) throw new OutOfTime();
  try {
    return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      timeout: left,
      maxBuffer: 256 * 1024 * 1024,
      ...(input !== undefined ? { input } : {}),
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env },
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      status?: number | null;
      stdout?: string;
      signal?: string;
    };
    if (e.code === "ETIMEDOUT" || e.signal === "SIGTERM") throw new OutOfTime();
    // `rev-parse --verify --quiet` answers "no" with exit 1 and no output.
    if (args.includes("--quiet") && e.status === 1) return "";
    throw err;
  }
}

function toTop(prefix: string, p: string): string {
  const joined = posix.normalize(posix.join(prefix, p));
  return joined === "" || joined === "./" ? "." : joined.replace(/\/$/, "");
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function reason(err: unknown): string {
  if (err instanceof OutOfTime) return "it took over the time budget";
  if (err instanceof Over) return err.message;
  const e = err as { stderr?: string; message?: string };
  return ((e.stderr || e.message || String(err)).trim().split("\n")[0] ?? "")
    .replace(/^(fatal|error): /, "")
    .slice(0, 120);
}
