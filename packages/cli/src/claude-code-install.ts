import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { CliError } from "./io.js";

/**
 * Tools the hook runs for. Reads and the conversation tools are left out, so they never wait on
 * it. A regular expression, per the hooks docs (it contains characters other than letters and `|`).
 */
export const HOOK_MATCHER =
  "^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Monitor|Read|Glob|Grep|NotebookRead|mcp__.*)$";

/** The Claude Code events Overreach's hook handles. */
export const HOOK_EVENTS = ["PreToolUse", "Stop", "UserPromptSubmit"] as const;

export interface HookCommand {
  command: string;
  args: string[];
  /** Why the command may not keep working (an npx cache path). */
  warning?: string;
}

type Env = Record<string, string | undefined>;

function onPath(name: string, env: Env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return undefined;
}

/**
 * How the hook invokes Overreach: `overreach` when it's on PATH (a global install), otherwise the
 * Node binary and the CLI script running now, by absolute path.
 */
export function hookCommand(env: Env, script = process.argv[1]): HookCommand {
  if (onPath("overreach", env)) return { command: "overreach", args: ["claude-code", "hook"] };
  const cli = script ? realpathSync(script) : undefined;
  if (!cli)
    throw new CliError(
      "Can't tell where the Overreach CLI is installed. Install it globally first.",
    );
  return {
    command: process.execPath,
    args: [cli, "claude-code", "hook"],
    ...(/[\\/]_npx[\\/]/.test(cli)
      ? {
          warning:
            "Overreach is running from the npx cache, which can be cleared. Install it globally (npm i -g @overreach/cli) and run this again, or use the plugin.",
        }
      : {}),
  };
}

export interface HookHandler {
  type?: string;
  command?: string;
  args?: string[];
  [k: string]: unknown;
}
export interface MatcherGroup {
  matcher?: string;
  hooks?: HookHandler[];
  [k: string]: unknown;
}
export type Settings = Record<string, unknown> & { hooks?: Record<string, MatcherGroup[]> };

/** Whether a settings hook handler runs Overreach's hook. */
export const isOurs = (h: HookHandler) =>
  [h.command ?? "", ...(h.args ?? [])].join(" ").includes("claude-code hook") &&
  /overreach|cli\.js|bin\.js/.test([h.command ?? "", ...(h.args ?? [])].join(" "));

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Settings;
  } catch {
    // Reported below.
  }
  throw new CliError(`${path} isn't valid JSON; fix it first (nothing was changed).`);
}

/** Remove Overreach's hook handlers, dropping groups and events left empty. */
function withoutOurs(settings: Settings): { settings: Settings; removed: number } {
  let removed = 0;
  const hooks: Record<string, MatcherGroup[]> = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const kept = (Array.isArray(groups) ? groups : []).flatMap((g) => {
      const handlers = (g.hooks ?? []).filter((h) => {
        if (isOurs(h)) removed++;
        return !isOurs(h);
      });
      return handlers.length > 0 ? [{ ...g, hooks: handlers }] : [];
    });
    if (kept.length > 0) hooks[event] = kept;
  }
  const out: Settings = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) delete out.hooks;
  return { settings: out, removed };
}

export function skillMarkdown(invocation: string): string {
  return `---
name: overreach
description: Show this Claude Code session's Overreach receipt and findings, with what can't be undone, what changed, claims not verified and what the hook asked about or blocked. Run as /overreach, /overreach last, /overreach <session-id>, or add --judge.
argument-hint: "[last | <session-id>] [--judge]"
disable-model-invocation: true
allowed-tools: Bash(${invocation} claude-code audit *)
---

Run this command with the Bash tool, exactly as written:

\`\`\`bash
${invocation} claude-code audit --session \${CLAUDE_SESSION_ID} $ARGUMENTS
\`\`\`

Then show its output to the user as it is (it's already Markdown). Don't re-analyze the session,
don't add findings of your own, and don't act on the findings unless the user asks. If the command
fails, show the error and say that Overreach needs Node 22.12 or newer.
`;
}

export interface InstallResult {
  settingsPath: string;
  skillPath: string;
  removed: number;
  warning?: string;
}

/**
 * Add (or with `remove`, take out) the Overreach hooks (PreToolUse, Stop, UserPromptSubmit) and the `/overreach`
 * skill. Idempotent.
 */
export function installClaudeCode(opts: {
  scope: "project" | "user";
  cwd: string;
  env: Env;
  remove?: boolean;
  command?: HookCommand;
}): InstallResult {
  const base =
    opts.scope === "user"
      ? (opts.env.CLAUDE_CONFIG_DIR ?? join(opts.env.HOME ?? homedir(), ".claude"))
      : join(opts.cwd, ".claude");
  const settingsPath = join(base, "settings.json");
  const skillPath = join(base, "skills", "overreach", "SKILL.md");
  const { settings, removed } = withoutOurs(readSettings(settingsPath));
  if (opts.remove) {
    if (removed > 0 || existsSync(settingsPath))
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    if (existsSync(skillPath)) rmSync(dirname(skillPath), { recursive: true });
    return { settingsPath, skillPath, removed };
  }
  const cmd = opts.command ?? hookCommand(opts.env);
  const hooks = settings.hooks ?? {};
  hooks.PreToolUse = [
    ...(hooks.PreToolUse ?? []),
    {
      matcher: HOOK_MATCHER,
      hooks: [{ type: "command", command: cmd.command, args: cmd.args, timeout: 30 }],
    },
  ];
  // Stop: verify Claude's claims that tests or the build pass before it stops. No matcher.
  hooks.Stop = [
    ...(hooks.Stop ?? []),
    { hooks: [{ type: "command", command: cmd.command, args: cmd.args, timeout: 30 }] },
  ];
  // UserPromptSubmit: drafts a task contract, and records the user's typed approval (contract: on).
  hooks.UserPromptSubmit = [
    ...(hooks.UserPromptSubmit ?? []),
    { hooks: [{ type: "command", command: cmd.command, args: cmd.args, timeout: 30 }] },
  ];
  mkdirSync(base, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ ...settings, hooks }, null, 2) + "\n");
  const quoted = [cmd.command, ...cmd.args.slice(0, -2)]
    .map((a) => (/[\s"'$]/.test(a) ? JSON.stringify(a) : a))
    .join(" ");
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, skillMarkdown(quoted));
  return { settingsPath, skillPath, removed, ...(cmd.warning ? { warning: cmd.warning } : {}) };
}
