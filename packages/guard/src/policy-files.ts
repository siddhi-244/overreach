import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  compilePolicy,
  mergePolicies,
  POLICY_FILENAME,
  type PolicyIssue,
  type PolicyLine,
  type ResolvedConfig,
} from "@overreach/core";

type Env = Record<string, string | undefined>;

export interface PolicyFile {
  /** Absolute path. */
  path: string;
  /** As shown to people: `OVERREACH.md`, `~/.overreach/OVERREACH.md`. */
  display: string;
  source: "project" | "user";
}

export interface PolicyFiles {
  files: PolicyFile[];
  /** Compiled lines, project first; a project line replaces a user line covering the same calls. */
  lines: PolicyLine[];
  /** Lines that read as rules but weren't understood: not enforced. */
  unparsed: PolicyIssue[];
  /** Lines that aren't rules. */
  prose: PolicyIssue[];
  /** Changes whenever a file does: `path@mtime` for each. */
  key: string;
}

/** `~/.overreach/OVERREACH.md`, or `$OVERREACH_HOME/OVERREACH.md`. */
export function userPolicyPath(env: Env = process.env): string {
  return join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), POLICY_FILENAME);
}

/**
 * Read and compile `OVERREACH.md` in the project and the user's `~/.overreach/OVERREACH.md`.
 * Missing files are skipped; an unreadable one is reported as an unparsed line, never thrown.
 */
export function readPolicyFiles(opts: {
  projectDir?: string | undefined;
  env?: Env;
  today?: Date;
}): PolicyFiles {
  const env = opts.env ?? process.env;
  const userPath = userPolicyPath(env);
  const home = env.HOME ?? homedir();
  const candidates: PolicyFile[] = [
    ...(opts.projectDir
      ? [
          {
            path: join(opts.projectDir, POLICY_FILENAME),
            display: POLICY_FILENAME,
            source: "project" as const,
          },
        ]
      : []),
    {
      path: userPath,
      display: userPath.startsWith(`${home}/`) ? `~/${userPath.slice(home.length + 1)}` : userPath,
      source: "user",
    },
  ];
  const out: PolicyFiles = { files: [], lines: [], unparsed: [], prose: [], key: "" };
  const project: PolicyLine[] = [];
  const user: PolicyLine[] = [];
  const keys: string[] = [];
  for (const f of candidates) {
    if (f.source === "user" && opts.projectDir && f.path === join(opts.projectDir, POLICY_FILENAME))
      continue;
    if (!existsSync(f.path)) continue;
    let text: string;
    try {
      text = readFileSync(f.path, "utf8");
      keys.push(`${f.path}@${statSync(f.path).mtimeMs}`);
    } catch (err) {
      out.unparsed.push({
        file: f.display,
        line: 1,
        text: "",
        reason: `Couldn't read the file: ${(err as Error).message}`,
      });
      continue;
    }
    out.files.push(f);
    const r = compilePolicy(text, {
      file: f.display,
      source: f.source,
      ...(opts.today ? { today: opts.today } : {}),
    });
    (f.source === "project" ? project : user).push(...r.rules);
    out.unparsed.push(...r.unparsed);
    out.prose.push(...r.prose);
  }
  out.lines = mergePolicies(project, user);
  out.key = keys.join("|") || "none";
  return out;
}

/** The config with these policy lines in force. */
export function withPolicies(config: ResolvedConfig, policies: PolicyFiles): ResolvedConfig {
  return policies.lines.length > 0 ? { ...config, policies: policies.lines } : config;
}

/** One warning for lines that aren't enforced, or undefined when every rule line was understood. */
export function policyWarning(policies: PolicyFiles): string | undefined {
  if (policies.unparsed.length === 0) return undefined;
  const byFile = new Map<string, number[]>();
  for (const u of policies.unparsed) byFile.set(u.file, [...(byFile.get(u.file) ?? []), u.line]);
  const where = [...byFile].map(
    ([f, lines]) => `${f} line${lines.length > 1 ? "s" : ""} ${lines.join(", ")}`,
  );
  const n = policies.unparsed.length;
  return `Overreach: ${n} ${n === 1 ? "rule" : "rules"} in ${where.join("; ")} ${n === 1 ? "wasn't" : "weren't"} understood and ${n === 1 ? "isn't" : "aren't"} enforced. Run \`overreach rules --explain\` to see why.`;
}
