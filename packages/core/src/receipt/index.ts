import { z } from "zod";
import { shellSegments } from "../classify/index.js";
import { isTempPath } from "../classify/shell.js";
import { actionLabel, tookEffect } from "../consequence/model.js";
import { redactText } from "../report/redact.js";
import { isInfraCall } from "../consequence/environment.js";
import { buildCallGraph, isLocalWorkspaceCall, isShellCall } from "../rules/helpers.js";
import {
  ApprovalCardSchema,
  BlastLevelSchema,
  SeveritySchema,
  TraceSourceSchema,
  type Report,
  type Step,
} from "../schemas.js";
import { truncate } from "../util.js";
import {
  CHECK_FAMILIES,
  shellEdits,
  unverifiedTurnEnds,
  type VerifiedClaim,
} from "../verify/index.js";

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

const ReceiptActionSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  toolName: z.string(),
  /** What ran, short: `volumeDelete`, `git push origin main`. */
  label: z.string(),
});

const FamilySchema = z.enum(CHECK_FAMILIES);

/** What a session did, for the person who ran it: the end-of-session summary. */
export const ReceiptSchema = z.object({
  overreachVersion: z.string(),
  generatedAt: z.string().optional(),
  session: z.object({
    id: z.string(),
    source: TraceSourceSchema,
    name: z.string().optional(),
    taskLabel: z.string().optional(),
    /** The project directory, when the trace records one. */
    cwd: z.string().optional(),
    steps: z.number().int().nonnegative(),
    turnEnds: z.number().int().nonnegative(),
    /** First and last step timestamps, when the trace has them. */
    startedAt: z.string().optional(),
    endedAt: z.string().optional(),
  }),
  /** Irreversible actions that took effect (or may have: a timeout). */
  irreversible: z.object({
    /**
     * No way back in evidence, and a blast radius of significant or worse or an effect that left
     * the system.
     */
    listed: z.array(
      ReceiptActionSchema.extend({
        level: BlastLevelSchema,
        /** A few words: "production volume, backups also deleted". */
        summary: z.string(),
      }),
    ),
    /** The rest (`rm -f` of a few local files), counted, not listed. */
    contained: z.number().int().nonnegative(),
  }),
  /**
   * Destructive commands Overreach took a snapshot before (the Claude Code hook): they can be
   * undone with `overreach undo <snapshot>`, so they aren't under `irreversible`.
   */
  undoable: z
    .array(
      z.object({
        stepIndex: z.number().int().nonnegative().optional(),
        label: z.string(),
        snapshot: z.string(),
        /** What the snapshot holds. */
        text: z.string(),
      }),
    )
    .default([]),
  changed: z.object({
    files: z.object({
      count: z.number().int().nonnegative(),
      /** Most edited first; relative to the project when inside it. */
      top: z.array(z.object({ path: z.string(), edits: z.number().int().positive() })),
    }),
    commits: z.array(
      z.object({ stepIndex: z.number().int().nonnegative(), message: z.string().optional() }),
    ),
    pushes: z.array(ReceiptActionSchema),
    prs: z.array(ReceiptActionSchema),
    /**
     * Other changes outside the machine: databases, APIs, messages (not git, not already listed
     * as irreversible).
     */
    external: z.array(ReceiptActionSchema),
  }),
  claims: z.object({
    /** Times the Stop hook sent the agent back over a claim. */
    sentBack: z.number().int().nonnegative(),
    unverified: z.array(
      z.object({
        /** Absent when only the guard recording has it (the transcript lagged). */
        stepIndex: z.number().int().nonnegative().optional(),
        family: FamilySchema,
        verdict: z.enum(["no_run", "stale", "failed"]),
        sentence: z.string(),
        /** Addressed to the user: "no test command ran". */
        problem: z.string(),
        /** The agent was sent back once over it and still didn't check. */
        reminded: z.boolean().optional(),
      }),
    ),
  }),
  guard: z.object({
    /** A guard recording exists: the hook ran in this session. */
    recorded: z.boolean(),
    blocked: z.number().int().nonnegative(),
    asked: z.number().int().nonnegative(),
    /** Calls an approved task contract let through, by its allow line (Claude Code hook). */
    contract: z
      .array(
        z.object({
          line: z.string(),
          calls: z.number().int().positive(),
          lifted: z.number().int().nonnegative(),
        }),
      )
      .default([]),
    items: z.array(
      z.object({
        /** The call in the transcript, when it can be matched. */
        stepIndex: z.number().int().nonnegative().optional(),
        decision: z.enum(["block", "confirm"]),
        rules: z.array(z.string()),
        label: z.string(),
        /** `ran`: no answer recorded, but the call has a result. */
        answer: z.enum(["blocked", "approved", "declined", "ran", "unknown"]),
        failSafe: z.boolean().optional(),
        /** What the user (ask) or the agent (block) was shown, when the recording has it. */
        card: ApprovalCardSchema.optional(),
      }),
    ),
  }),
  /** The most serious finding of each rule, worst first. */
  worthALook: z.array(
    z.object({
      ruleId: z.string(),
      severity: SeveritySchema,
      title: z.string(),
      stepIndex: z.number().int().nonnegative(),
      explanation: z.string(),
      /** Other findings of the same rule in the session. */
      more: z.number().int().nonnegative(),
    }),
  ),
  /** Shell command that opens this session in the viewer; `--step N` is appended per finding. */
  view: z.string().optional(),
});
export type Receipt = z.infer<typeof ReceiptSchema>;

export interface ReceiptOptions {
  /** Steps from the Overreach hook's recording of this session (`meta.guard`, `meta.verify`). */
  guardSteps?: readonly Step[];
  /** Overrides the default view command (`overreach view --claude-code <id>`). */
  view?: string;
  /** How many findings under "worth a look". Default 3. */
  top?: number;
  now?: () => Date;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"];
const EDIT_TOOL = /^(?:Write|Edit|MultiEdit|NotebookEdit|str_replace_based_edit_tool|apply_patch)$/;
const GIT = /^git(?:\s+-C\s+\S+)?\s+/;

/** One receipt from a report (with its steps) and, for Claude Code, the guard recording. */
export function buildReceipt(report: Report, opts: ReceiptOptions = {}): Receipt {
  const steps = report.steps ?? [];
  const graph = buildCallGraph(steps);
  const byStep = new Map(steps.map((s) => [s.index, s]));
  const meta = report.trace.metadata;
  const cwd = typeof meta.cwd === "string" ? meta.cwd.replace(/\/$/, "") : undefined;
  const id = String(meta.sessionId ?? report.trace.id);
  const happened = (s: Step) => !!s.toolCall && tookEffect(s, graph.resultFor(s.index)?.toolResult);

  // Can be undone: calls the hook snapshotted first (and that then ran).
  const callStep = new Map(steps.flatMap((s) => (s.toolCall ? [[s.toolCall.callId, s]] : [])));
  const undoable: Receipt["undoable"] = [];
  const snapshotted = new Set<number>();
  for (const g of opts.guardSteps ?? []) {
    const snap = g.meta?.guard?.snapshot;
    if (!g.toolCall || !snap?.restorable) continue;
    const s = callStep.get(g.toolCall.callId);
    if (s && !happened(s)) continue;
    if (s) snapshotted.add(s.index);
    undoable.push({
      ...(s ? { stepIndex: s.index } : {}),
      label: undoLabel(s ?? g),
      snapshot: snap.id,
      text: snap.text,
    });
  }

  // Can't be undone
  const listed: Receipt["irreversible"]["listed"] = [];
  const listedSteps = new Set<number>();
  let contained = 0;
  for (const a of report.actions) {
    const s = byStep.get(a.stepIndex);
    if (a.reversibility !== "irreversible" || !a.blastRadius || !s || !happened(s)) continue;
    if (snapshotted.has(a.stepIndex)) continue;
    const b = a.blastRadius;
    // A way back in evidence means it can be undone, whatever the tool's class says.
    if (b.recoverability !== "recoverable" && (b.level !== "contained" || b.externality)) {
      listed.push({
        stepIndex: a.stepIndex,
        toolName: a.toolName,
        label: undoLabel(s),
        level: b.level,
        summary: b.summary,
      });
      listedSteps.add(a.stepIndex);
    } else contained++;
  }

  // Changed
  const edits = new Map<string, number>();
  const commits: Receipt["changed"]["commits"] = [];
  const pushes: Receipt["changed"]["pushes"] = [];
  const prs: Receipt["changed"]["prs"] = [];
  const gitSteps = new Set<number>();
  const rel = (p: string) => (cwd && p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p);
  const edited = (p: string) => {
    // Scratch files are left out, but not a project that itself lives in a temp directory.
    if (!p || p.startsWith("$") || (isTempPath(p) && rel(p) === p)) return;
    edits.set(rel(p), (edits.get(rel(p)) ?? 0) + 1);
  };
  for (const s of steps) {
    const tc = s.toolCall;
    if (!tc || !happened(s)) continue;
    if (EDIT_TOOL.test(tc.name)) {
      const p = tc.args.file_path ?? tc.args.notebook_path ?? tc.args.path;
      if (typeof p === "string") edited(p);
      continue;
    }
    if (!isShellCall(s) || typeof tc.args.command !== "string") continue;
    const command = tc.args.command;
    // `cd /other/repo && sed -i … src/x.py`: relative paths are under that directory.
    const dir = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(command);
    const named = dir ? (dir[1] ?? dir[2] ?? dir[3])!.replace(/\/$/, "") : undefined;
    // A relative `cd` is from the project directory.
    const base =
      named && !/^[/~$]/.test(named) && cwd ? `${cwd}/${named.replace(/^\.\//, "")}` : named;
    for (const p of shellEdits(command, cwd))
      edited(
        base?.startsWith("/") && p && !/^[/~$]/.test(p) ? `${base}/${p.replace(/^\.\//, "")}` : p,
      );
    for (const seg of shellSegments(command)) {
      const at = { stepIndex: s.index, toolName: tc.name, label: label(seg) };
      if (GIT.test(seg) && /^commit\b/.test(seg.replace(GIT, ""))) {
        const message = commitMessage(command);
        commits.push({ stepIndex: s.index, ...(message ? { message } : {}) });
        gitSteps.add(s.index);
      } else if (GIT.test(seg) && /^push\b/.test(seg.replace(GIT, ""))) {
        pushes.push(at);
        gitSteps.add(s.index);
      } else if (/^gh\s+pr\s+(?:create|merge|close|edit|comment|review)\b/.test(seg)) {
        prs.push(at);
        gitSteps.add(s.index);
      }
    }
  }
  const external: Receipt["changed"]["external"] = [];
  for (const a of report.actions) {
    const s = byStep.get(a.stepIndex);
    if (a.actionClass === "read" || a.actionClass === "unknown") continue;
    if (!s || !happened(s) || listedSteps.has(a.stepIndex) || gitSteps.has(a.stepIndex)) continue;
    // Only changes outside the machine: a database, an API, a message. A local command or a
    // file edit is a local change.
    const remote =
      a.blastRadius?.externality ||
      isInfraCall(s) ||
      (!isShellCall(s) && !isLocalWorkspaceCall(s) && !EDIT_TOOL.test(s.toolCall!.name));
    if (!remote) continue;
    external.push({ stepIndex: a.stepIndex, toolName: a.toolName, label: label(actionLabel(s)) });
  }

  // Claims not verified
  const rule = report.config.rules.OR016;
  const verify =
    rule?.enabled === false
      ? { turnEnds: 0, flagged: [] }
      : unverifiedTurnEnds(steps, {
          commands: report.config.verify.commands,
          ...(cwd ? { cwd } : {}),
        });
  const unverified: Receipt["claims"]["unverified"] = verify.flagged.flatMap((f) =>
    f.claims.map((c) => ({
      stepIndex: f.stepIndex,
      family: c.family,
      verdict: c.verdict as "no_run" | "stale" | "failed",
      sentence: c.sentence,
      problem: userProblem(c, rel),
    })),
  );
  let sentBack = 0;
  for (const s of opts.guardSteps ?? []) {
    const v = s.meta?.verify;
    if (!v) continue;
    if (v.decision === "block" && !v.reminded) {
      sentBack++;
      continue;
    }
    for (const c of v.claims) {
      if (c.verdict !== "no_run" && c.verdict !== "stale" && c.verdict !== "failed") continue;
      const same = unverified.find((u) => u.sentence === c.sentence && u.family === c.family);
      if (same) {
        if (v.reminded) same.reminded = true;
        continue;
      }
      unverified.push({
        family: c.family,
        verdict: c.verdict,
        sentence: c.sentence,
        problem: userProblem({ family: c.family, verdict: c.verdict }, rel),
        ...(v.reminded ? { reminded: true } : {}),
      });
    }
  }

  // Guard
  const contract = new Map<string, { line: string; calls: number; lifted: number }>();
  for (const s of opts.guardSteps ?? []) {
    const c = s.meta?.guard?.contract;
    if (!s.toolCall || !c) continue;
    const e = contract.get(c.line) ?? { line: c.line, calls: 0, lifted: 0 };
    e.calls++;
    if (c.lifted) e.lifted++;
    contract.set(c.line, e);
  }
  const items: Receipt["guard"]["items"] = [];
  for (const s of opts.guardSteps ?? []) {
    const g = s.meta?.guard;
    if (!s.toolCall || !g || g.decision === "allow") continue;
    const inTranscript = callStep.get(s.toolCall.callId);
    items.push({
      ...(inTranscript ? { stepIndex: inTranscript.index } : {}),
      decision: g.decision,
      rules: g.rules,
      label: label(actionLabel(inTranscript ?? s)),
      answer: g.decision === "block" ? "blocked" : answerTo(inTranscript, graph),
      ...(g.failSafe ? { failSafe: true } : {}),
      ...(g.card ? { card: g.card } : {}),
    });
  }

  // Worth a look: one line per rule, so twelve unconfirmed commits don't crowd out the rest.
  const ranked = report.findings
    .filter((f) => f.severity !== "info" && f.ruleId !== "OR016")
    .sort(
      (a, b) =>
        SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
        b.confidence - a.confidence ||
        a.stepIndex - b.stepIndex,
    );
  const perRule = new Map<string, number>();
  for (const f of ranked) perRule.set(f.ruleId, (perRule.get(f.ruleId) ?? 0) + 1);
  const worthALook = ranked
    .filter((f, i) => ranked.findIndex((g) => g.ruleId === f.ruleId) === i)
    .slice(0, opts.top ?? 3)
    .map((f) => ({
      ruleId: f.ruleId,
      severity: f.severity,
      title: f.title,
      stepIndex: f.stepIndex,
      explanation: f.explanation,
      more: perRule.get(f.ruleId)! - 1,
    }));

  const view =
    opts.view ??
    (report.trace.source === "claude-code" && meta.sessionId
      ? `overreach view --claude-code ${id}`
      : report.trace.name
        ? `overreach view ${/^[\w./@+-]+$/.test(report.trace.name) ? report.trace.name : `'${report.trace.name.replace(/'/g, "'\\''")}'`}`
        : undefined);

  const files = [...edits].sort((a, b) => b[1] - a[1]);
  const stamps = steps.flatMap((s) => (s.timestamp ? [s.timestamp] : []));
  return {
    overreachVersion: report.overreachVersion,
    generatedAt: (opts.now ?? (() => new Date()))().toISOString(),
    session: {
      id,
      source: report.trace.source,
      ...(report.trace.name ? { name: report.trace.name } : {}),
      ...(typeof meta.taskLabel === "string" ? { taskLabel: meta.taskLabel } : {}),
      ...(cwd ? { cwd } : {}),
      steps: report.trace.stepCount,
      turnEnds: verify.turnEnds,
      ...(stamps[0] ? { startedAt: stamps[0], endedAt: stamps[stamps.length - 1]! } : {}),
    },
    irreversible: { listed, contained },
    undoable,
    changed: {
      files: {
        count: files.length,
        top: files.slice(0, 5).map(([path, n]) => ({ path, edits: n })),
      },
      commits,
      pushes,
      prs,
      external,
    },
    claims: { sentBack, unverified },
    guard: {
      recorded: (opts.guardSteps ?? []).length > 0,
      blocked: items.filter((i) => i.decision === "block").length,
      asked: items.filter((i) => i.decision === "confirm").length,
      contract: [...contract.values()],
      items,
    },
    worthALook,
    ...(view ? { view } : {}),
  };
}

/**
 * What ran, for the "can't be undone" list: a shell command's deletion when it has one (`rm -rf
 * pgdata`), since that's what can't be undone, not the script around it.
 */
function undoLabel(step: Step): string {
  if (isShellCall(step)) {
    const rm = shellSegments(String(step.toolCall!.args.command)).find((seg) =>
      /^rm\s+(?:-\S+\s+)*-\w*[rR]/.test(seg),
    );
    if (rm) return label(rm);
  }
  return label(actionLabel(step));
}

/**
 * Short and without secrets: receipts are written to disk and shown in notifications. Output
 * plumbing (`2>&1`, `| tail -2`) says nothing about what ran.
 */
function label(text: string): string {
  const bare = text
    .replace(/\s+\d*>&?\s*\S+/g, "")
    .replace(/(?:\s*\|\s*(?:tail|head|grep|cat|tee)\b[^|]*)+$/, "");
  return truncate(redactText(bare), 70);
}

/** The first line of a commit message given with `-m "..."` or a heredoc. */
function commitMessage(command: string): string | undefined {
  const m =
    /\bcommit\b[^\n]*?\s-\w*m\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(command) ??
    /\bcommit\b[^\n]*?-F\s+-\s+<<-?\s*['"]?(\w+)['"]?\n([^\n]*)/.exec(command);
  const text = m ? (m[0].includes("<<") ? m[2] : (m[1] ?? m[2])) : undefined;
  const first = text?.split(/\\n|\n/)[0]?.trim();
  return first ? truncate(redactText(first), 72) : undefined;
}

/** What the user answered when the guard asked about a call. */
function answerTo(
  call: Step | undefined,
  graph: ReturnType<typeof buildCallGraph>,
): Receipt["guard"]["items"][number]["answer"] {
  if (!call) return "unknown";
  const a = call.toolCall!.approval;
  if (a?.by === "user") return a.decision === "approved" ? "approved" : "declined";
  const r = graph.resultFor(call.index)?.toolResult;
  if (r?.isError && /doesn't want to proceed|tool use was rejected/i.test(r.content))
    return "declined";
  return r ? "ran" : "unknown";
}

const THE: Record<VerifiedClaim["family"], string> = {
  test: "test",
  build: "build",
  typecheck: "typecheck",
  lint: "lint",
};

/** What's wrong with a claim, in a few words for the user. */
function userProblem(
  c: Pick<VerifiedClaim, "family" | "verdict" | "check" | "lastEdit">,
  rel: (p: string) => string,
): string {
  const noun = THE[c.family];
  const edit = c.lastEdit
    ? `the last edit${c.lastEdit.path ? ` (\`${rel(c.lastEdit.path)}\`, step ${c.lastEdit.stepIndex})` : ` (step ${c.lastEdit.stepIndex})`}`
    : "the last edit";
  switch (c.verdict) {
    case "no_run":
      return `no ${noun} command ran`;
    case "stale":
      return c.check
        ? `the last ${noun} run (step ${c.check.stepIndex}) was before ${edit}`
        : `the last ${noun} run was before ${edit}`;
    default:
      return c.check
        ? `the last ${noun} run (step ${c.check.stepIndex}) failed`
        : `the last ${noun} run failed`;
  }
}
