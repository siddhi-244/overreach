import { z } from "zod";
import type { GuardVerdict } from "../guard/session.js";
import type { PlannedProbe, PreviewPlan } from "../preview/index.js";

/**
 * Safety net (F5): before a destructive local command runs, Overreach saves what it would destroy,
 * so `overreach undo <id>` can put it back. Claude Code's `/rewind` restores only files its own
 * Edit and Write tools changed; this covers what Bash does. This module is the pure half: which
 * commands a snapshot covers, the stored format, and what a snapshot does to the decision. Taking
 * and restoring snapshots reads and writes files and git, so that lives in the CLI.
 *
 * Where snapshots live (decision C): git state as refs under `refs/overreach/snapshots/` in the
 * repo (objects only: the user's index, stash and branches are never touched); files under
 * `~/.overreach/snapshots/<project>/`, never in the repo. Kept 7 days, 1 GB in all.
 */

export const SNAPSHOT_REF_PREFIX = "refs/overreach/snapshots/";

/** Limits for one snapshot: over any of them there is no snapshot, and the decision stands. */
export const SNAPSHOT_LIMITS = {
  bytes: 100 * 1024 * 1024,
  files: 20_000,
  ms: 500,
} as const;

/** Retention across all snapshots on the machine. */
export const SNAPSHOT_RETENTION = {
  days: 7,
  bytes: 1024 * 1024 * 1024,
} as const;

const WorktreeEntrySchema = z.object({
  /** The working tree (and index) of a repo, before `reset --hard`, `checkout --`, `clean`. */
  kind: z.literal("worktree"),
  command: z.enum(["reset", "discard", "clean"]),
  repo: z.string(),
  /** The ref that keeps the snapshot commit (and the trees below) alive. */
  ref: z.string(),
  commit: z.string(),
  /** Tracked and untracked files as they were (the snapshot commit's tree). */
  tree: z.string(),
  /** The index as it was. */
  indexTree: z.string(),
  /** HEAD before the command; absent in a repo with no commits. */
  head: z.string().optional(),
  /** What the command leaves the covered files as: undo puts back only files still like that. */
  afterTree: z.string(),
  /** `reset --hard <ref>` moves HEAD here. */
  afterHead: z.string().optional(),
  /** Pathspecs relative to the repo root (`.` for all). */
  scope: z.array(z.string()),
  /** Exact permission bits of the files saved (git keeps only the executable bit). */
  modes: z.record(z.string(), z.number().int()).optional(),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

const RefEntrySchema = z.object({
  /** A stash or branch tip before `stash drop` / `branch -D`. */
  kind: z.literal("ref"),
  what: z.enum(["stash", "branch"]),
  repo: z.string(),
  ref: z.string(),
  commit: z.string(),
  /** The branch name, or the stash's reference (`stash@{0}`). */
  name: z.string(),
  /** The stash's message. */
  subject: z.string().optional(),
});

const RemoteEntrySchema = z.object({
  /** A remote branch before a force-push: recorded, not restorable by Overreach alone. */
  kind: z.literal("remote"),
  repo: z.string(),
  ref: z.string(),
  remote: z.string(),
  branch: z.string(),
  commit: z.string(),
  /** The commit came from a lease, so it's exactly what the push replaces. */
  exact: z.boolean(),
});

const FileItemSchema = z.object({
  /** Absolute path in the project. */
  path: z.string(),
  type: z.enum(["file", "dir", "symlink"]),
  mode: z.number().int(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  /** SHA-256 of a file's content. */
  sha256: z.string().optional(),
  /** A symlink's target. */
  link: z.string().optional(),
  /** Where the copy is, relative to the snapshot's directory. */
  stored: z.string().optional(),
  /** `mv` over this file: what will be there afterwards (the moved file). Absent: nothing. */
  after: z.object({ sha256: z.string(), size: z.number().int().nonnegative() }).optional(),
});

const FilesEntrySchema = z.object({
  /** Files and directories before `rm` (or `mv` over them), copied out of the project. */
  kind: z.literal("files"),
  items: z.array(FileItemSchema),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});

export const SnapshotEntrySchema = z.discriminatedUnion("kind", [
  WorktreeEntrySchema,
  RefEntrySchema,
  RemoteEntrySchema,
  FilesEntrySchema,
]);
export type SnapshotEntry = z.infer<typeof SnapshotEntrySchema>;

export const SnapshotMetaSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  createdAt: z.string(),
  /** The project directory the snapshot belongs to. */
  project: z.string(),
  cwd: z.string(),
  tool: z.string(),
  command: z.string(),
  sessionId: z.string().optional(),
  entries: z.array(SnapshotEntrySchema),
  files: z.number().int().nonnegative(),
  /** What the snapshot holds (copied files, or files saved in git), for the retention cap. */
  bytes: z.number().int().nonnegative(),
});
export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;

export interface SnapshotCoverage {
  /** Segments a snapshot can restore (or, for a force-push, record). */
  covered: PlannedProbe[];
  /** Destructive segments it can't, with why. */
  uncovered: Array<{ segment: string; reason: string }>;
}

/**
 * Which of a command's destructive segments a snapshot covers (v1): git reset/checkout/restore/
 * clean, stash drop, branch -D, a force-push (recorded only), and `rm` or `mv`-over of paths
 * inside the project. Not: anything outside the project, `find -delete`, targets the shell
 * computes, and segments after another command that changes things first.
 */
export function snapshotCoverage(
  plan: PreviewPlan,
  projectDir: string | undefined,
): SnapshotCoverage {
  const out: SnapshotCoverage = {
    covered: [],
    uncovered: plan.unmeasured.map((segment) => ({
      segment,
      reason: "its target is only known when the shell runs",
    })),
  };
  for (const p of plan.probes) {
    const why = uncoveredWhy(p, projectDir);
    if (why) out.uncovered.push({ segment: p.segment, reason: why });
    else out.covered.push(p);
  }
  return out;
}

function uncoveredWhy(p: PlannedProbe, projectDir: string | undefined): string | undefined {
  if (p.afterOther) return "an earlier command in the line changes things first";
  const probe = p.probe;
  switch (probe.kind) {
    case "git-reset":
    case "git-discard":
    case "git-clean":
    case "git-stash-drop":
    case "git-branch-delete":
    case "git-push-force":
      return undefined;
    case "find-delete":
      return "find -delete isn't snapshotted";
    case "rm":
    case "mv": {
      const paths =
        probe.kind === "rm"
          ? probe.targets.map((t) => t.path)
          : [...probe.sources.map((t) => t.path), probe.dest.path];
      return paths.every((path) => insideProject(path, projectDir))
        ? undefined
        : "it's outside the project";
    }
  }
}

/** Strictly inside the project, and not in its `.git`. */
export function insideProject(path: string, projectDir: string | undefined): boolean {
  if (!projectDir) return false;
  const root = projectDir.replace(/\/+$/, "");
  return path.startsWith(`${root}/`) && !/\/\.git(?:\/|$)/.test(path.slice(root.length));
}

/**
 * The decision once a snapshot is taken (decision D): a CC002 ask about local git state (reset,
 * checkout, restore, clean) whose every destructive segment is in the snapshot becomes allow.
 * Force-pushes stay asks (the remote is shared), and so does anything partly uncovered.
 */
export function lowerForSnapshot(
  decision: {
    decision: GuardVerdict;
    findings: ReadonlyArray<{ ruleId: string; verdict: GuardVerdict }>;
  },
  plan: PreviewPlan,
  coverage: SnapshotCoverage,
): GuardVerdict {
  if (decision.decision !== "confirm") return decision.decision;
  const decisive = decision.findings.filter((f) => f.verdict === "confirm");
  if (decisive.length === 0 || decisive.some((f) => f.ruleId !== "CC002")) return decision.decision;
  if (coverage.uncovered.length > 0 || coverage.covered.length !== plan.probes.length)
    return decision.decision;
  if (plan.probes.some((p) => p.probe.kind === "git-push-force" || p.afterEffects))
    return decision.decision;
  // Every CC002 segment must be one the snapshot restores.
  if (!plan.probes.some((p) => /^git-(reset|discard|clean)$/.test(p.probe.kind)))
    return decision.decision;
  return "allow";
}

/** Whether every entry of a snapshot can be restored by `overreach undo` (a remote can't). */
export function restorable(meta: SnapshotMeta): boolean {
  return meta.entries.length > 0 && meta.entries.every((e) => e.kind !== "remote");
}

/** What a snapshot holds, in a few words: "the working tree (3 changed files)", "branch `feat`". */
export function describeSnapshot(meta: SnapshotMeta): string {
  const parts = meta.entries.map((e) => {
    switch (e.kind) {
      case "worktree":
        return e.command === "clean"
          ? `${count(e.files, "untracked file")}`
          : `the working tree (${count(e.files, "uncommitted file")})`;
      case "ref":
        return e.what === "stash" ? `${e.name}` : `branch \`${e.name}\` at ${e.commit.slice(0, 7)}`;
      case "remote":
        return `\`${e.remote}/${e.branch}\` at ${e.commit.slice(0, 7)}${e.exact ? "" : " (as of your last fetch)"}`;
      case "files":
        return count(e.files, "file");
    }
  });
  return [...new Set(parts)].join(", ");
}

/** The card's snapshot line, and what Claude is told when the call goes ahead. */
export function snapshotNote(meta: SnapshotMeta): { text: string; context: string } {
  const what = describeSnapshot(meta);
  // Claude may be in a project with only the plugin installed, where `overreach` isn't on PATH.
  const fallback = ` (\`npx @overreach/cli undo ${meta.id}\` if \`overreach\` isn't installed)`;
  if (!restorable(meta)) {
    const remote = meta.entries.find((e) => e.kind === "remote");
    return {
      text: `Overreach saved ${what}; \`overreach undo ${meta.id}\` shows how to push it back`,
      context: `Overreach recorded ${remote ? `\`${remote.remote}/${remote.branch}\`` : "the remote branch"} before this push (snapshot ${meta.id}). To put it back, run \`overreach undo ${meta.id}\`${fallback} for the command.`,
    };
  }
  return {
    text: `snapshot ${meta.id} has ${what}: \`overreach undo ${meta.id}\``,
    context: `Overreach saved a snapshot before this command (${what}). If it was a mistake, \`overreach undo ${meta.id}\`${fallback} restores it.`,
  };
}

/** A sortable id: `20261226-153012-a1b2`. */
export function snapshotId(now: Date, random: string): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${random}`;
}

/** The directory name for a project's snapshots, like Claude Code's project directories. */
export function projectKey(projectDir: string): string {
  return projectDir.replace(/[^A-Za-z0-9]/g, "-");
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
}
