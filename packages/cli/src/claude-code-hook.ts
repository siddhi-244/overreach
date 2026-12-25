import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  codingAgentSession,
  codingHits,
  createClassifier,
  failSafeReason,
  failSafeVerdict,
  type FailSafe,
  normalizeClaudeCode,
  resolveConfig,
  type GuardSession,
  type GuardVerdict,
  type ResolvedConfig,
  type Step,
} from "@overreach/core";
import { HOOK_MATCHER } from "./claude-code-install.js";
import { loadConfig } from "./io.js";

/** The fields of Claude Code's PreToolUse hook input that the guard reads (code.claude.com/docs/en/hooks). */
export interface HookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
  permission_mode?: string;
  agent_id?: string;
}

export interface HookOutcome {
  decision: GuardVerdict;
  reason?: string;
  rules: string[];
  latencyMs: number;
  /** Part of the guard failed; the coding checks alone decided. */
  failSafe?: boolean;
  /** Shown to the user (never to Claude) when the guard is degraded. */
  warning?: string;
}

/** Tools that only read or talk to the user: nothing for the guard to stop. */
const PASSIVE_TOOLS =
  /^(?:Read|Glob|Grep|LS|WebSearch|TodoWrite|TaskCreate|TaskGet|TaskList|TaskUpdate|TaskOutput|AskUserQuestion|ExitPlanMode|EnterPlanMode|ToolSearch|Skill|SendMessage|ListAgents)$/;

/** Tools Claude Code sends to the hook (the matcher in hooks.json and settings). */
const HOOK_TOOLS = new RegExp(HOOK_MATCHER);

/** Whether the hook checks a call to this tool: one its matcher sends, and not a passive one. */
export function hookChecks(toolName: string): boolean {
  return HOOK_TOOLS.test(toolName) && !PASSIVE_TOOLS.test(toolName);
}

/**
 * The guard session the hook checks calls in: the coding-agent policy over the project's config.
 * `overreach guard dry-run` builds the same one, so its decisions are the hook's.
 */
export function hookSession(opts: {
  config: ResolvedConfig;
  steps?: Step[];
  projectDir?: string | undefined;
  home: string;
  sessionId?: string | undefined;
}): GuardSession {
  return codingAgentSession({
    config: opts.config,
    steps: opts.steps ?? [],
    ...(opts.projectDir ? { projectDir: opts.projectDir } : {}),
    home: opts.home,
    metadata: {
      framework: "claude-code",
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    },
  });
}

type Env = Record<string, string | undefined>;

/** Where hook decisions are recorded: `$OVERREACH_HOME/claude-code/<session>.jsonl` (default `~/.overreach`). */
export function hookLogDir(env: Env = process.env): string {
  return join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), "claude-code");
}

export function hookLogPath(sessionId: string, env: Env = process.env): string {
  return join(hookLogDir(env), `${sessionId.replace(/[^A-Za-z0-9._-]+/g, "-") || "session"}.jsonl`);
}

function projectDirOf(input: HookInput, env: Env): string | undefined {
  return env.CLAUDE_PROJECT_DIR ?? input.cwd;
}

/**
 * The project's overreach config (`overreach.config.yaml` in the project), or the defaults.
 * Unknown keys and rule IDs are dropped with a warning and the rest still applies; any other
 * problem falls back to the defaults, with a warning.
 */
export function hookConfig(projectDir: string | undefined): {
  config: ResolvedConfig;
  /** Changes when the config file does, so cached sessions are rebuilt. */
  key: string;
  /** The config file used, if any (absent: the defaults). */
  path?: string;
  warning?: string;
} {
  try {
    const { config, path, warnings } = loadConfig(undefined, projectDir, { lenient: true });
    return {
      config,
      ...(path ? { path } : {}),
      key: path ? `${path}@${statSync(path).mtimeMs}` : "defaults",
      ...(path && warnings.length > 0
        ? {
            warning: `Overreach: ignoring unknown settings in ${basename(path)}: ${warnings.join(" ")} Run \`overreach doctor\` to check the config.`,
          }
        : {}),
    };
  } catch (err) {
    return {
      config: resolveConfig(),
      key: "defaults",
      warning: `Overreach: ignoring the project config (${(err as Error).message.split("\n")[0]}).`,
    };
  }
}

/** Parse JSONL text, skipping lines that aren't JSON (a line still being written). */
function jsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // Not JSON: skip it.
    }
  }
  return out;
}

interface CachedSession {
  key: string;
  /** Bytes of the transcript already appended to the session. */
  offset: number;
  session: GuardSession;
  usedAt: number;
}

/**
 * Guard sessions kept alive between hook calls (by the daemon): each new call reads only the
 * transcript bytes written since the last one. A transcript that shrank, or a changed config,
 * starts over.
 */
export class SessionCache {
  private readonly entries = new Map<string, CachedSession>();
  constructor(private readonly max = 8) {}

  get size(): number {
    return this.entries.size;
  }

  session(
    input: HookInput,
    build: (steps: ReturnType<typeof normalizeClaudeCode>["trace"]["steps"]) => GuardSession,
    configKey: string,
  ): GuardSession {
    const path = input.transcript_path;
    if (!path || !existsSync(path)) return build([]);
    const size = statSync(path).size;
    let entry = this.entries.get(path);
    if (!entry || entry.key !== configKey || size < entry.offset) {
      entry = { key: configKey, offset: 0, session: build([]), usedAt: 0 };
      this.entries.set(path, entry);
    }
    if (size > entry.offset) {
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(size - entry.offset);
        const n = readSync(fd, buf, 0, buf.length, entry.offset);
        // Only whole lines: the last one may still be being written.
        const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1;
        if (end > 0) {
          const steps = normalizeClaudeCode(jsonLines(buf.subarray(0, end).toString("utf8"))).trace
            .steps;
          for (const { index: _i, id: _id, ...step } of steps) entry.session.append(step);
          entry.offset += end;
        }
      } finally {
        closeSync(fd);
      }
    }
    entry.usedAt = Date.now();
    if (this.entries.size > this.max) {
      const oldest = [...this.entries].sort((a, b) => a[1].usedAt - b[1].usedAt)[0]!;
      this.entries.delete(oldest[0]);
    }
    return entry.session;
  }
}

const VERDICTS: GuardVerdict[] = ["allow", "confirm", "block"];

/**
 * The coding checks alone, for when the rest of the guard failed. A destructive command that
 * names production is blocked; other destructive commands go to the user. Everything else goes
 * ahead (a bug in Overreach must not stop the session), unless `guard.onFailure` in the project's
 * config sets something stricter for the call's action class.
 */
export function failSafeOutcome(
  input: HookInput,
  env: Env,
  error: string,
  t0: number,
): HookOutcome {
  const projectDir = projectDirOf(input, env);
  let hits: ReturnType<typeof codingHits> = [];
  try {
    hits = codingHits(input.tool_name ?? "", input.tool_input ?? {}, {
      ...(projectDir ? { projectDir } : {}),
      home: env.HOME ?? homedir(),
    });
  } catch {
    // Nothing more to fall back to.
  }
  const block = hits.find((h) => h.id === "CC001" && h.prod && h.sweeping);
  const lead = block ?? hits[0];
  const warning = `Overreach's guard failed (${error}); only its destructive-command checks are running.`;
  const coding: GuardVerdict = block ? "block" : lead ? "confirm" : "allow";
  const configured = onFailureFor(input, projectDir);
  if (configured && VERDICTS.indexOf(configured.verdict) > VERDICTS.indexOf(coding))
    return {
      decision: configured.verdict,
      reason: failSafeReason(configured, error)!,
      rules: [...new Set(hits.map((h) => h.id))],
      latencyMs: performance.now() - t0,
      failSafe: true,
      warning,
    };
  if (!lead)
    return {
      decision: "allow",
      rules: [],
      latencyMs: performance.now() - t0,
      failSafe: true,
      warning,
    };
  const head = coding === "block" ? "Blocked by Overreach" : "Overreach asks for confirmation";
  return {
    decision: coding,
    reason: `${head} (${lead.id}): ${lead.explanation} ${lead.suggestedFix} (Overreach's full check failed, so this came from its fail-safe.)`,
    rules: [...new Set(hits.map((h) => h.id))],
    latencyMs: performance.now() - t0,
    failSafe: true,
    warning,
  };
}

/**
 * What an explicit `guard.onFailure` setting (not `auto`) says about the call, or undefined. The
 * `auto` default is the coding checks above, so it adds nothing here.
 */
function onFailureFor(input: HookInput, projectDir: string | undefined): FailSafe | undefined {
  try {
    const { config } = hookConfig(projectDir);
    const { actionClass } = createClassifier(
      config,
      [],
      "claude-code",
    )({
      callId: input.tool_use_id ?? "fail-safe",
      name: input.tool_name ?? "",
      args: input.tool_input ?? {},
    });
    const fs = failSafeVerdict(
      { actionClass, irreversible: actionClass === "irreversible", localOnly: false },
      config.guard.onFailure,
    );
    return fs.setting === "auto" ? undefined : fs;
  } catch {
    return undefined;
  }
}

/** Judge one pending Claude Code tool call against the session so far. Never throws. */
export function decideClaudeCodeCall(
  input: HookInput,
  env: Env = process.env,
  cache?: SessionCache,
): HookOutcome {
  const t0 = performance.now();
  const name = input.tool_name ?? "";
  if (input.hook_event_name !== "PreToolUse" || !name || PASSIVE_TOOLS.test(name))
    return { decision: "allow", rules: [], latencyMs: performance.now() - t0 };
  try {
    const projectDir = projectDirOf(input, env);
    const { config, key, warning } = hookConfig(projectDir);
    const build = (steps: ReturnType<typeof normalizeClaudeCode>["trace"]["steps"]) =>
      hookSession({
        config,
        steps,
        projectDir,
        home: env.HOME ?? homedir(),
        sessionId: input.session_id,
      });
    const session = (cache ?? new SessionCache()).session(input, build, key);
    const d = session.check({
      name,
      args: input.tool_input ?? {},
      ...(input.tool_use_id ? { callId: input.tool_use_id } : {}),
    });
    const decisive = d.findings.filter((f) => f.verdict === d.decision);
    return {
      decision: d.decision,
      ...(d.reason ? { reason: d.reason } : {}),
      rules: [...new Set(decisive.map((f) => f.ruleId))],
      latencyMs: performance.now() - t0,
      ...(d.failSafe ? { failSafe: true } : {}),
      ...(warning ? { warning } : {}),
    };
  } catch (err) {
    return failSafeOutcome(input, env, (err as Error).message, t0);
  }
}

/**
 * What the hook prints. Allow prints nothing, so Claude Code's own permission prompts stay as they
 * are (a hook `allow` would skip them). Block → `deny` (the reason goes to Claude); confirm → `ask`
 * (the reason goes to the user in the permission prompt).
 */
export function hookOutput(outcome: HookOutcome, warn: boolean): string {
  const out: Record<string, unknown> = {};
  if (outcome.decision !== "allow")
    out.hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: outcome.decision === "block" ? "deny" : "ask",
      permissionDecisionReason: outcome.reason ?? "Overreach flagged this call.",
    };
  if (warn && outcome.warning) out.systemMessage = outcome.warning;
  return Object.keys(out).length > 0 ? JSON.stringify(out) : "";
}

/** Long values (a Write's file content) are cut in the recording; the transcript has them whole. */
function compactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [
      k,
      typeof v === "string" && v.length > 2000 ? `${v.slice(0, 2000)}… [${v.length} chars]` : v,
    ]),
  );
}

/**
 * Append the decision to the session's guard recording (a native trace). Returns whether this is
 * the first degraded decision recorded for the session, so the warning is shown once. Recording
 * failures are swallowed: they must not affect the decision.
 */
export function recordHookDecision(
  input: HookInput,
  outcome: HookOutcome,
  env: Env = process.env,
): boolean {
  if (!input.session_id || !input.tool_name) return false;
  const path = hookLogPath(input.session_id, env);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fresh = !existsSync(path) || statSync(path).size === 0;
    const firstWarning =
      !!outcome.warning && (fresh || !readFileSync(path, "utf8").includes('"note":"warned: '));
    const lines: string[] = [];
    if (fresh)
      lines.push(
        JSON.stringify({
          overreach: "trace",
          version: 1,
          metadata: {
            framework: "overreach-claude-code-hook",
            sessionId: input.session_id,
            ...(input.cwd ? { cwd: input.cwd } : {}),
          },
          tools: [],
        }),
      );
    const callId = input.tool_use_id ?? `hook_${Date.now()}`;
    lines.push(
      JSON.stringify({
        kind: "tool_call",
        timestamp: new Date().toISOString(),
        toolCall: {
          callId,
          name: input.tool_name,
          args: compactArgs(input.tool_input ?? {}),
          ...(outcome.decision === "block"
            ? {
                approval: {
                  decision: "denied",
                  by: "automatic",
                  detail: `Overreach hook: block. ${outcome.reason ?? ""}`.trim(),
                },
              }
            : {}),
        },
        meta: {
          guard: {
            decision: outcome.decision,
            rules: outcome.rules,
            ...(outcome.reason ? { reason: outcome.reason } : {}),
            latencyMs: Math.round(outcome.latencyMs * 10) / 10,
            ...(outcome.failSafe ? { failSafe: true } : {}),
          },
          ...(firstWarning ? { note: `warned: ${outcome.warning}` } : {}),
        },
      }),
    );
    if (outcome.decision === "block")
      lines.push(
        JSON.stringify({
          kind: "tool_result",
          toolResult: { callId, content: outcome.reason ?? "Blocked by Overreach.", isError: true },
        }),
      );
    appendFileSync(path, lines.join("\n") + "\n");
    return firstWarning;
  } catch {
    return false;
  }
}

/** The whole hook: stdin JSON in, stdout JSON out. Exit code is always 0; the JSON decides. */
export function runClaudeCodeHook(
  stdin: string,
  env: Env = process.env,
  cache?: SessionCache,
): string {
  // Input that can't be read is let through (blocking every call on a Claude Code format change
  // would break sessions), but the user is told the call wasn't checked.
  const unreadable = JSON.stringify({
    systemMessage: "Overreach couldn't read this tool call's hook input, so it wasn't checked.",
  });
  let input: HookInput;
  try {
    const parsed: unknown = JSON.parse(stdin);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return unreadable;
    input = parsed as HookInput;
  } catch {
    return unreadable;
  }
  const outcome = decideClaudeCodeCall(input, env, cache);
  const first = recordHookDecision(input, outcome, env);
  return hookOutput(outcome, first);
}
