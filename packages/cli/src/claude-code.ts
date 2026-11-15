import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliError } from "./io.js";

/**
 * Where Claude Code keeps session transcripts, per its docs: `~/.claude/projects/<project>/
 * <session-id>.jsonl` (or under `CLAUDE_CONFIG_DIR`), where `<project>` is the working directory
 * with every non-alphanumeric character replaced by `-`. Names over 200 characters are truncated
 * and get a hash, so for those the project is found by the `cwd` recorded in the transcript.
 */
export function claudeProjectsDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

export function projectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export interface ClaudeSession {
  path: string;
  sessionId: string;
  project: string;
  mtimeMs: number;
  size: number;
}

/** Top-level session transcripts (subagent transcripts live in `<session>/subagents/` and are skipped). */
export function listClaudeSessions(projectsDir: string): ClaudeSession[] {
  if (!existsSync(projectsDir)) return [];
  const out: ClaudeSession[] = [];
  for (const project of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(projectsDir, project.name);
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const path = join(dir, f.name);
      const st = statSync(path);
      out.push({
        path,
        sessionId: f.name.slice(0, -".jsonl".length),
        project: project.name,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** The `cwd` a transcript records, read from its first few KB. */
function recordedCwd(path: string): string | undefined {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/
      .exec(buf.subarray(0, n).toString("utf8"))?.[1]
      ?.replace(/\\(.)/g, "$1");
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolve `--claude-code latest` (newest session for this directory, else newest anywhere) or
 * `--claude-code <session-id>` (a full id or a unique prefix).
 */
export function findClaudeSession(
  spec: string,
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  /** For `latest`: skip this session (the one asking), and prefer its project. */
  exclude?: string,
): { session: ClaudeSession; note?: string } {
  const dir = claudeProjectsDir(env);
  const listed = listClaudeSessions(dir);
  const current = exclude ? listed.find((s) => s.sessionId === exclude) : undefined;
  const all = spec === "latest" && exclude ? listed.filter((s) => s.sessionId !== exclude) : listed;
  if (current && spec === "latest") {
    const sibling = all.find((s) => s.project === current.project);
    if (sibling) return { session: sibling };
  }
  if (all.length === 0)
    throw new CliError(
      `No Claude Code sessions found in ${dir}. Set CLAUDE_CONFIG_DIR if Claude Code keeps them elsewhere.`,
    );
  if (spec === "latest" || spec === "") {
    const name = projectDirName(cwd);
    const here =
      name.length <= 200
        ? all.filter((s) => s.project === name)
        : all.filter(
            (s) => s.project.startsWith(name.slice(0, 200)) && recordedCwd(s.path) === cwd,
          );
    if (here[0]) return { session: here[0] };
    return {
      session: all[0]!,
      note: `No Claude Code session for ${cwd}; using the most recent one (${all[0]!.project}).`,
    };
  }
  const matches = all.filter((s) => s.sessionId === spec || s.sessionId.startsWith(spec));
  if (matches.length === 1) return { session: matches[0]! };
  if (matches.length > 1)
    throw new CliError(
      `"${spec}" matches ${matches.length} sessions: ${matches
        .slice(0, 5)
        .map((s) => s.sessionId)
        .join(", ")}. Use more of the id.`,
    );
  throw new CliError(`No Claude Code session "${spec}" in ${dir}.`);
}
