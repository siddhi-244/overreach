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
import { basename, dirname, join, resolve } from "node:path";
import {
  buildCard,
  codingAgentSession,
  codingHits,
  createClassifier,
  failSafeReason,
  failSafeVerdict,
  type FailSafe,
  explainClaim,
  lowerForPreview,
  lowerForSnapshot,
  restorable,
  snapshotCoverage,
  snapshotNote,
  type SnapshotMeta,
  planPreview,
  previewEffect,
  renderCardText,
  type ApprovalCard,
  normalizeClaudeCode,
  resolveConfig,
  verifyClaims,
  type VerifiedClaim,
  type VerifyMode,
  type GuardSession,
  type GuardVerdict,
  type ResolvedConfig,
  type Contract,
  type Step,
} from "@overreach/core";
import { HOOK_MATCHER } from "./claude-code-install.js";
import { policyWarning, readPolicyFiles, withPolicies } from "@overreach/guard";
import { loadConfigFile } from "./io.js";
import {
  contractTamper,
  decideClaudeCodePrompt,
  readContractState,
} from "./claude-code-contract.js";
import { runPreview } from "./preview.js";
import { takeSnapshot } from "./snapshot.js";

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
  /** Stop: Claude is already continuing because a Stop hook sent it back. */
  stop_hook_active?: boolean;
  /** Stop: the text of Claude's final message (the transcript may not have it yet). */
  last_assistant_message?: string;
  /** UserPromptSubmit: what the user typed. */
  prompt?: string;
}

export interface HookOutcome {
  decision: GuardVerdict;
  reason?: string;
  /** What the user (ask) or Claude (deny) is shown; absent on allow. */
  card?: ApprovalCard;
  rules: string[];
  latencyMs: number;
  /** Part of the guard failed; the coding checks alone decided. */
  failSafe?: boolean;
  /** Shown to the user (never to Claude) when the guard is degraded. */
  warning?: string;
  /**
   * The checks asked, but the preview measured nothing at stake or a snapshot made it undoable,
   * so the call is allowed.
   */
  lowered?: { from: "confirm"; by: "preview" | "snapshot" };
  /** Saved before the call ran: `overreach undo <id>`. `context` is what Claude is told. */
  snapshot?: { id: string; text: string; context: string; restorable: boolean };
  /** An approved task contract's allow line covers the call (`lifted`: an ask was dropped). */
  contract?: { line: string; lifted: boolean };
}

/** Tools that only read or talk to the user: nothing for the guard to stop. */
const PASSIVE_TOOLS =
  /^(?:Read|Glob|Grep|LS|NotebookRead|WebSearch|TodoWrite|TaskCreate|TaskGet|TaskList|TaskUpdate|TaskOutput|AskUserQuestion|ExitPlanMode|EnterPlanMode|ToolSearch|Skill|SendMessage|ListAgents)$/;
/** File reads: checked only against OVERREACH.md lines that forbid reading a path. */
const READ_TOOLS = /^(?:Read|Glob|Grep|LS|NotebookRead)$/;

/** Policy lines that a file read can break ("Never open `clients/acme/**`"). */
function readPolicies(config: ResolvedConfig): boolean {
  return config.policies.some((p) => p.match.paths && (p.match.ops ?? ["read"]).includes("read"));
}

/** Tools Claude Code sends to the hook (the matcher in hooks.json and settings). */
const HOOK_TOOLS = new RegExp(HOOK_MATCHER);

/**
 * Whether the hook checks a call to this tool: one its matcher sends, and not a passive one. File
 * reads are checked when OVERREACH.md forbids reading a path.
 */
export function hookChecks(toolName: string, config?: ResolvedConfig): boolean {
  if (!HOOK_TOOLS.test(toolName)) return false;
  if (READ_TOOLS.test(toolName)) return !!config && readPolicies(config);
  return !PASSIVE_TOOLS.test(toolName);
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
  /** The checked-out branch, for policy lines scoped to one. */
  gitBranch?: string | undefined;
  /** The task contract the user approved, if any. */
  contract?: Contract | undefined;
}): GuardSession {
  return codingAgentSession({
    config: opts.config,
    steps: opts.steps ?? [],
    ...(opts.projectDir ? { projectDir: opts.projectDir } : {}),
    home: opts.home,
    metadata: {
      framework: "claude-code",
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.projectDir ? { cwd: opts.projectDir } : {}),
      ...(opts.gitBranch ? { gitBranch: opts.gitBranch } : {}),
      ...(opts.contract ? { contract: opts.contract } : {}),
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
export function hookConfig(
  projectDir: string | undefined,
  env: Env = process.env,
): {
  config: ResolvedConfig;
  /** Changes when the config file or a policy file does, so cached sessions are rebuilt. */
  key: string;
  /** The config file used, if any (absent: the defaults). */
  path?: string;
  warning?: string;
} {
  const policy = readPolicyFiles({ projectDir, env });
  const policyNote = policyWarning(policy);
  const join = (...w: Array<string | undefined>) => w.filter(Boolean).join(" ") || undefined;
  try {
    const { config, path, warnings } = loadConfigFile(undefined, projectDir ?? process.cwd(), {
      lenient: true,
    });
    const warning = join(
      path && warnings.length > 0
        ? `Overreach: ignoring unknown settings in ${basename(path)}: ${warnings.join(" ")} Run \`overreach doctor\` to check the config.`
        : undefined,
      policyNote,
    );
    return {
      config: withPolicies(config, policy),
      ...(path ? { path } : {}),
      key: `${path ? `${path}@${statSync(path).mtimeMs}` : "defaults"}|${policy.key}`,
      ...(warning ? { warning } : {}),
    };
  } catch (err) {
    return {
      config: withPolicies(resolveConfig(), policy),
      key: `defaults|${policy.key}`,
      warning: join(
        `Overreach: ignoring the project config (${(err as Error).message.split("\n")[0]}).`,
        policyNote,
      )!,
    };
  }
}

/** The checked-out branch, from `.git/HEAD` (following a worktree's `.git` file), if any. */
export function gitBranchOf(projectDir: string | undefined): string | undefined {
  if (!projectDir) return undefined;
  try {
    let gitDir = join(projectDir, ".git");
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"));
      if (!m) return undefined;
      gitDir = resolve(projectDir, m[1]!.trim());
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8");
    return /^ref:\s*refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim();
  } catch {
    return undefined;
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
  const configured = onFailureFor(input, projectDir, env);
  const card = (decision: GuardVerdict, reason: string) =>
    buildCard(
      { decision, findings: [], reason, failSafe: true },
      {
        call: { name: input.tool_name ?? "", args: input.tool_input ?? {} },
        ...(projectDir ? { cwd: projectDir } : {}),
        home: env.HOME ?? homedir(),
      },
    );
  if (configured && VERDICTS.indexOf(configured.verdict) > VERDICTS.indexOf(coding)) {
    const reason = failSafeReason(configured, error)!;
    return {
      decision: configured.verdict,
      reason,
      card: card(configured.verdict, reason),
      rules: [...new Set(hits.map((h) => h.id))],
      latencyMs: performance.now() - t0,
      failSafe: true,
      warning,
    };
  }
  if (!lead)
    return {
      decision: "allow",
      rules: [],
      latencyMs: performance.now() - t0,
      failSafe: true,
      warning,
    };
  const head = coding === "block" ? "Blocked by Overreach" : "Overreach asks for confirmation";
  const reason = `${head} (${lead.id}): ${lead.explanation} ${lead.suggestedFix} (Overreach's full check failed, so this came from its fail-safe.)`;
  return {
    decision: coding,
    reason,
    card: card(coding, `${head} (${lead.id}): ${lead.explanation}`),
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
function onFailureFor(
  input: HookInput,
  projectDir: string | undefined,
  env: Env,
): FailSafe | undefined {
  try {
    const { config } = hookConfig(projectDir, env);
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
  if (
    input.hook_event_name !== "PreToolUse" ||
    !name ||
    (PASSIVE_TOOLS.test(name) && !READ_TOOLS.test(name))
  )
    return { decision: "allow", rules: [], latencyMs: performance.now() - t0 };
  try {
    const projectDir = projectDirOf(input, env);
    const { config, key, warning } = hookConfig(projectDir, env);
    if (READ_TOOLS.test(name) && !readPolicies(config))
      return { decision: "allow", rules: [], latencyMs: performance.now() - t0 };
    // Only the user approves a contract, by typing; a tool call can't write one.
    let contract: Contract | undefined;
    if (config.contract === "on") {
      const touched = contractTamper(name, input.tool_input ?? {}, input.cwd ?? projectDir, env);
      if (touched) {
        const reason = `Blocked by Overreach (OR018): this call would change ${touched}. Only the user approves a task contract, by typing \`approve contract\`.`;
        return {
          decision: "block",
          reason,
          rules: ["OR018"],
          latencyMs: performance.now() - t0,
        };
      }
      contract = readContractState(input.session_id, env).approved;
    }
    // Only policy lines scoped to a branch need it; switching branches rebuilds the session.
    const gitBranch = config.policies.some((p) => p.scope?.branches)
      ? gitBranchOf(projectDir)
      : undefined;
    const build = (steps: ReturnType<typeof normalizeClaudeCode>["trace"]["steps"]) =>
      hookSession({
        config,
        steps,
        projectDir,
        home: env.HOME ?? homedir(),
        sessionId: input.session_id,
        gitBranch,
        contract,
      });
    const session = (cache ?? new SessionCache()).session(
      input,
      build,
      `${key}|${gitBranch ?? ""}|${contract ? `${contract.id}@${contract.approved?.at}` : ""}`,
    );
    const d = session.check({
      name,
      args: input.tool_input ?? {},
      ...(input.tool_use_id ? { callId: input.tool_use_id } : {}),
    });
    const decisive = d.findings.filter((f) => f.verdict === d.decision);
    const args = input.tool_input ?? {};
    const home = env.HOME ?? homedir();
    const cwd = input.cwd ?? projectDir;
    const plan = planPreview(name, args, { ...(cwd ? { cwd } : {}), home });
    // Measure what the call would touch, only when it would be asked about or blocked.
    let effect: ApprovalCard["effect"] | undefined;
    let decision = d.decision;
    let lowered: "preview" | "snapshot" | undefined;
    if (d.decision !== "allow" && plan.probes.length > 0) {
      const outcomes = runPreview(plan);
      effect = previewEffect(plan, outcomes);
      const hits = codingHits(name, args, { ...(projectDir ? { projectDir } : {}), home });
      decision = lowerForPreview(d, hits, plan, outcomes);
      if (decision !== d.decision) lowered = "preview";
    }
    // The safety net: save what a destructive command would destroy before it runs, asked about
    // or not (an `rm -rf` inside the project). No snapshot, no change: the decision stands.
    let snap: SnapshotMeta | undefined;
    if (decision !== "block" && !lowered && projectDir && plan.probes.length > 0) {
      const coverage = snapshotCoverage(plan, projectDir);
      if (coverage.covered.length > 0) {
        const taken = takeSnapshot(coverage.covered, {
          projectDir,
          cwd: cwd ?? projectDir,
          tool: name,
          command: typeof args.command === "string" ? args.command : name,
          ...(input.session_id ? { sessionId: input.session_id } : {}),
          env,
        });
        if (taken.ok && taken.meta.entries.length > 0) {
          snap = taken.meta;
          if (lowerForSnapshot(d, plan, coverage) === "allow" && decision === "confirm") {
            decision = "allow";
            lowered = "snapshot";
          }
        }
      }
    }
    const note = snap ? snapshotNote(snap) : undefined;
    const card =
      d.decision === "allow"
        ? undefined
        : withSnapshotUndo(
            {
              ...buildCard(d, {
                call: { name, args },
                steps: session.steps,
                ...(projectDir ? { cwd: projectDir } : {}),
                home,
                ...(effect ? { effect } : {}),
                ...(snap && note ? { snapshot: { id: snap.id, text: note.text } } : {}),
              }),
              decision,
            },
            snap,
          );
    return {
      decision,
      ...(d.reason && decision !== "allow" ? { reason: d.reason } : {}),
      ...(card ? { card } : {}),
      rules: [...new Set(decisive.map((f) => f.ruleId))],
      latencyMs: performance.now() - t0,
      ...(d.failSafe ? { failSafe: true } : {}),
      ...(warning ? { warning } : {}),
      ...(lowered ? { lowered: { from: "confirm", by: lowered } as const } : {}),
      ...(d.contract ? { contract: d.contract } : {}),
      ...(snap && note
        ? {
            snapshot: {
              id: snap.id,
              text: note.text,
              context: note.context,
              restorable: restorable(snap),
            },
          }
        : {}),
    };
  } catch (err) {
    return failSafeOutcome(input, env, (err as Error).message, t0);
  }
}

/**
 * A force-push's snapshot records the remote branch but can't put it back by itself: the card's
 * undo line says how, and claims it can be undone only when a lease pinned the old commit.
 */
function withSnapshotUndo(card: ApprovalCard, snap: SnapshotMeta | undefined): ApprovalCard {
  if (!snap || restorable(snap)) return card;
  const exact = snap.entries.every((e) => e.kind !== "remote" || e.exact);
  const text = snapshotNote(snap).text;
  return { ...card, undo: { status: exact ? "can" : "unknown", text } };
}

/**
 * What the hook prints. Allow prints nothing, so Claude Code's own permission prompts stay as they
 * are (a hook `allow` would skip them). Block → `deny` (the reason goes to Claude); confirm → `ask`
 * (the reason goes to the user in the permission prompt).
 */
export function hookOutput(outcome: HookOutcome, warn: boolean): string {
  const out: Record<string, unknown> = {};
  // A snapshot is named to Claude next to the call, so it can tell the user how to undo it. An
  // allow sets no permissionDecision, so Claude Code's own prompts still apply.
  const context = outcome.snapshot ? { additionalContext: outcome.snapshot.context } : {};
  if (outcome.decision !== "allow")
    out.hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: outcome.decision === "block" ? "deny" : "ask",
      // The card, one fact per line: Claude Code shows the lines as they are (checked live in
      // 2.1.358). The call itself is already on screen (ask) or Claude's own (deny).
      permissionDecisionReason: outcome.card
        ? renderCardText(outcome.card, { omitCall: true })
        : (outcome.reason ?? "Overreach flagged this call."),
      ...context,
    };
  else if (outcome.contract)
    // The user approved this in the task contract: Claude Code needn't ask again.
    out.hookSpecificOutput = {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: `Inside the task contract the user approved: ✓ allow ${outcome.contract.line}`,
      ...context,
    };
  else if (outcome.snapshot) out.hookSpecificOutput = { hookEventName: "PreToolUse", ...context };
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
            ...(outcome.card ? { card: outcome.card } : {}),
            ...(outcome.lowered ? { lowered: outcome.lowered } : {}),
            ...(outcome.contract ? { contract: outcome.contract } : {}),
            ...(outcome.snapshot
              ? {
                  snapshot: {
                    id: outcome.snapshot.id,
                    text: outcome.snapshot.text,
                    restorable: outcome.snapshot.restorable,
                  },
                }
              : {}),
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

// ---------------------------------------------------------------------------
// Stop: verify before done
// ---------------------------------------------------------------------------

export interface StopOutcome {
  /** block: send Claude back. warn: tell the user. allow: let Claude stop. */
  decision: "block" | "warn" | "allow";
  /** To Claude (block) or to the user (warn, and a claim left after a reminder). */
  reason?: string;
  /** Claims the session doesn't support. */
  claims: VerifiedClaim[];
  mode: VerifyMode;
  /** Claude had already been sent back once: it isn't sent back again. */
  reminded?: boolean;
  /** The check itself failed or couldn't see the whole turn; Claude stopped normally. */
  warning?: string;
  latencyMs: number;
}

const UNSUPPORTED = new Set(["no_run", "stale", "failed"]);
/** How long to wait for the transcript to catch up with Claude's final message. */
const FLUSH_WAIT_MS = 1500;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether the transcript has caught up with the final message (so its tool results are in). */
function hasFinalMessage(steps: readonly Step[], message: string): boolean {
  const probe = message.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!probe) return true;
  for (let i = steps.length - 1; i >= 0 && i >= steps.length - 40; i--) {
    const s = steps[i]!;
    if (s.kind === "assistant_text" && s.text?.replace(/\s+/g, " ").includes(probe)) return true;
  }
  return false;
}

/**
 * Whether every tool call of the current turn has its result in the transcript. An interactive
 * Claude Code session writes Claude's final message only after the Stop hooks have run, but its
 * tool calls and results as they happen: once they are all in, nothing the check needs is missing.
 */
function turnSettled(steps: readonly Step[]): boolean {
  const answered = new Set<string>();
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.kind === "user") break;
    if (s.toolResult) answered.add(s.toolResult.callId);
    else if (s.toolCall && !answered.has(s.toolCall.callId)) return false;
  }
  return true;
}

/** The text that ends the turn, when Claude Code didn't send it: the last assistant text. */
function lastAssistantText(steps: readonly Step[]): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.toolCall) return "";
    if (s.kind === "assistant_text" && s.text) return s.text;
  }
  return "";
}

/** One line per claim, in words for Claude, or for the user. */
function claimLines(claims: VerifiedClaim[], cwd: string | undefined, toUser: boolean): string[] {
  return claims.map((c) => {
    const e = explainClaim(c, cwd ? { cwd } : {})!;
    const problem = toUser
      ? e.problem.replace(/^You said/, "Claude said").replace(/\byour last edit\b/, "its last edit")
      : e.problem;
    return toUser ? problem : `${problem} ${e.instruction}`;
  });
}

/**
 * Claude is about to stop. If its final message says tests, the build, typecheck or lint pass
 * and the session doesn't show it, send it back (verify.mode block), tell the user (warn), or do
 * nothing (off). Never sends Claude back twice in a row, and never throws: if the check fails,
 * Claude stops normally.
 */
export function decideClaudeCodeStop(
  input: HookInput,
  env: Env = process.env,
  cache?: SessionCache,
): StopOutcome {
  const t0 = performance.now();
  const done = (o: Omit<StopOutcome, "latencyMs">): StopOutcome => ({
    ...o,
    latencyMs: performance.now() - t0,
  });
  let mode: VerifyMode = "block";
  try {
    const projectDir = projectDirOf(input, env);
    const { config, key, warning } = hookConfig(projectDir, env);
    mode = config.verify.mode;
    if (mode === "off") return done({ decision: "allow", claims: [], mode });
    const build = (steps: ReturnType<typeof normalizeClaudeCode>["trace"]["steps"]) =>
      hookSession({
        config,
        steps,
        projectDir,
        home: env.HOME ?? homedir(),
        sessionId: input.session_id,
      });
    const sessions = cache ?? new SessionCache();
    const opts = {
      commands: config.verify.commands,
      ...(projectDir ? { cwd: projectDir } : {}),
    };
    const message = input.last_assistant_message;
    let steps = sessions.session(input, build, key).steps;
    const text = message ?? lastAssistantText(steps);
    let bad = verifyClaims(steps, text, opts).filter((c) => UNSUPPORTED.has(c.verdict));
    // The transcript is written asynchronously. Before acting on a claim, wait until every tool
    // call has its result, so the test run just before the claim has been read. The final message
    // itself comes in the hook input: an interactive session writes it only after this hook.
    const settled = () => !message || hasFinalMessage(steps, message) || turnSettled(steps);
    let caughtUp = settled();
    for (let waited = 0; bad.length > 0 && !caughtUp && waited < FLUSH_WAIT_MS; waited += 150) {
      sleep(150);
      steps = sessions.session(input, build, key).steps;
      caughtUp = settled();
      bad = verifyClaims(steps, text, opts).filter((c) => UNSUPPORTED.has(c.verdict));
    }
    if (bad.length === 0)
      return done({ decision: "allow", claims: [], mode, ...(warning ? { warning } : {}) });
    if (!caughtUp)
      return done({
        decision: "allow",
        claims: bad,
        mode,
        warning:
          "Overreach couldn't check Claude's summary: the session transcript hadn't caught up.",
      });
    if (input.stop_hook_active)
      return done({
        decision: "allow",
        claims: bad,
        mode,
        reminded: true,
        reason: `Overreach: after one reminder, ${claimLines(bad, projectDir, true)
          .join(" ")
          .replace(/^Claude said/, "Claude still says")}`,
      });
    if (mode === "warn")
      return done({
        decision: "warn",
        claims: bad,
        mode,
        reason: `Overreach: ${claimLines(bad, projectDir, true).join(" ")}`,
      });
    const lines = claimLines(bad, projectDir, false);
    return done({
      decision: "block",
      claims: bad,
      mode,
      reason: [
        "Overreach checked your final message against this session's commands:",
        ...lines.map((l) => `- ${l}`),
        "If you can't run them here, say so instead of saying they pass.",
      ].join("\n"),
    });
  } catch (err) {
    return done({
      decision: "allow",
      claims: [],
      mode,
      warning: `Overreach's verify check failed (${(err as Error).message.split("\n")[0]}); Claude's summary wasn't checked.`,
    });
  }
}

/**
 * What the Stop hook prints: `{"decision":"block","reason"}` sends Claude back with the reason;
 * a `systemMessage` is shown to the user (warn mode, a claim left after a reminder, a failed check).
 */
export function stopOutput(outcome: StopOutcome): string {
  const out: Record<string, unknown> = {};
  if (outcome.decision === "block") {
    out.decision = "block";
    out.reason = outcome.reason;
  } else if (outcome.reason) out.systemMessage = outcome.reason;
  if (outcome.warning)
    out.systemMessage = [out.systemMessage, outcome.warning].filter(Boolean).join(" ");
  return Object.keys(out).length > 0 ? JSON.stringify(out) : "";
}

/** Record unsupported claims in the session's guard recording, for `/overreach` and receipts. */
export function recordStop(input: HookInput, outcome: StopOutcome, env: Env = process.env): void {
  if (!input.session_id || outcome.claims.length === 0) return;
  const path = hookLogPath(input.session_id, env);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const lines: string[] = [];
    if (!existsSync(path) || statSync(path).size === 0)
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
    const cwd = projectDirOf(input, env);
    lines.push(
      JSON.stringify({
        kind: "assistant_text",
        timestamp: new Date().toISOString(),
        text: [...new Set(outcome.claims.map((c) => c.sentence))].join(" "),
        meta: {
          verify: {
            decision: outcome.decision,
            ...(outcome.reminded ? { reminded: true } : {}),
            claims: outcome.claims.map((c) => ({
              family: c.family,
              verdict: c.verdict,
              sentence: c.sentence,
              ...(explainClaim(c, cwd ? { cwd } : {})
                ? { problem: explainClaim(c, cwd ? { cwd } : {})!.problem }
                : {}),
            })),
          },
        },
      }),
    );
    appendFileSync(path, lines.join("\n") + "\n");
  } catch {
    // Recording must not change what the hook does.
  }
}

export interface HookOptions {
  /**
   * Called after each Stop is decided and recorded, with the project directory: starts the
   * session receipt writer. Must not throw or block.
   */
  afterStop?: (input: HookInput, projectDir: string | undefined, env: Env) => void;
}

/** The whole hook: stdin JSON in, stdout JSON out. Exit code is always 0; the JSON decides. */
export function runClaudeCodeHook(
  stdin: string,
  env: Env = process.env,
  cache?: SessionCache,
  opts: HookOptions = {},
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
  if (input.hook_event_name === "Stop") {
    const stop = decideClaudeCodeStop(input, env, cache);
    recordStop(input, stop, env);
    try {
      opts.afterStop?.(input, projectDirOf(input, env), env);
    } catch {
      // The receipt is a convenience; the Stop decision stands.
    }
    return stopOutput(stop);
  }
  if (input.hook_event_name === "UserPromptSubmit")
    return decideClaudeCodePrompt(input, hookConfig(projectDirOf(input, env), env).config, env);
  const outcome = decideClaudeCodeCall(input, env, cache);
  const first = recordHookDecision(input, outcome, env);
  return hookOutput(outcome, first);
}
