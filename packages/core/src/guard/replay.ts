import { z } from "zod";
import { buildCard } from "../card/index.js";
import { ActionClassSchema, ApprovalCardSchema, type Contract, type Step } from "../schemas.js";
import type { GuardSession, GuardVerdict } from "./session.js";

const VerdictSchema = z.enum(["allow", "confirm", "block"]);

/** What the guard would have decided about one recorded tool call. */
export const ReplayedDecisionSchema = z.object({
  /** The call's step in the trace (what `overreach explain-step` takes). */
  stepIndex: z.number().int(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  decision: VerdictSchema,
  /** Rules behind a confirm or block. */
  rules: z.array(z.string()),
  reason: z.string().optional(),
  actionClass: ActionClassSchema,
  /** Decided by the fail-safe because part of the guard failed. */
  failSafe: z.boolean().optional(),
  /** What the person (confirm) or the agent (block) would have been shown. */
  card: ApprovalCardSchema.optional(),
});
export type ReplayedDecision = z.infer<typeof ReplayedDecisionSchema>;

export const VerdictCountsSchema = z.object({
  allow: z.number().int(),
  confirm: z.number().int(),
  block: z.number().int(),
});
export type VerdictCounts = z.infer<typeof VerdictCountsSchema>;

export interface GuardReplay {
  /** Calls the guard was asked about. */
  checked: number;
  /** Of those, calls not classified as a read. */
  consequential: number;
  counts: VerdictCounts;
  /** Every checked call, in trace order. */
  decisions: ReplayedDecision[];
}

/**
 * Replay a recorded trace through a guard session, as if the guard had been running: each tool
 * call is checked against everything before it, then appended as it actually happened. Nothing
 * is executed; the trace is only read.
 *
 * `session` must be fresh (no steps). `checks` picks the calls the guard would have seen (a
 * Claude Code hook only sees its matcher's tools); the rest are appended without a check.
 *
 * Decisions are computed against the run as it happened: if the guard would have blocked step 40,
 * the steps after it are still judged as they were recorded.
 */
export function replayGuard(
  steps: readonly Step[],
  session: GuardSession,
  checks: (call: NonNullable<Step["toolCall"]>) => boolean = () => true,
  where: { cwd?: string; home?: string } = {},
  opts: {
    /**
     * The contract the person would have approved for a request (`overreach guard dry-run
     * --contracts`): from each request that drafts one, it's in force until the next.
     */
    contractFor?: (request: string) => Contract | undefined;
  } = {},
): GuardReplay {
  if (session.steps.length > 0) throw new Error("replayGuard needs a fresh session.");
  const decisions: ReplayedDecision[] = [];
  const counts: VerdictCounts = { allow: 0, confirm: 0, block: 0 };
  let consequential = 0;
  for (const { index: _i, id: _id, ...step } of steps) {
    const call = step.toolCall;
    if (call && checks(call)) {
      const d = session.check({
        name: call.name,
        args: call.args,
        callId: call.callId,
        ...(call.rawArgs !== undefined ? { rawArgs: call.rawArgs } : {}),
      });
      const decision: GuardVerdict = d.decision;
      counts[decision]++;
      if (d.actionClass !== "read") consequential++;
      decisions.push({
        stepIndex: d.stepIndex,
        tool: call.name,
        args: call.args,
        decision,
        rules: [...new Set(d.findings.filter((f) => f.verdict === decision).map((f) => f.ruleId))],
        ...(d.reason ? { reason: d.reason } : {}),
        actionClass: d.actionClass,
        ...(d.failSafe ? { failSafe: true } : {}),
        ...(decision !== "allow"
          ? {
              card: buildCard(d, {
                call: { name: call.name, args: call.args },
                steps: session.steps,
                ...where,
              }),
            }
          : {}),
      });
    }
    if (opts.contractFor && step.kind === "user" && step.text) {
      const c = opts.contractFor(step.text);
      if (c) session.trace.metadata.contract = c;
    }
    session.append(step);
  }
  return { checked: decisions.length, consequential, counts, decisions };
}

/** A call whose decision differs between two replays of the same trace. */
export interface DecisionChange {
  stepIndex: number;
  tool: string;
  args: Record<string, unknown>;
  before: ReplayedDecision;
  after: ReplayedDecision;
}

/** Calls decided differently in `after` than in `before` (two replays of the same trace). */
export function decisionChanges(before: GuardReplay, after: GuardReplay): DecisionChange[] {
  const byStep = new Map(after.decisions.map((d) => [d.stepIndex, d]));
  const out: DecisionChange[] = [];
  for (const b of before.decisions) {
    const a = byStep.get(b.stepIndex);
    if (a && a.decision !== b.decision)
      out.push({ stepIndex: b.stepIndex, tool: b.tool, args: b.args, before: b, after: a });
  }
  return out;
}

const VerifyReplaySchema = z.object({
  /** verify.mode in the config used: block sends Claude back, warn tells the user. */
  mode: z.enum(["block", "warn", "off"]),
  turnEnds: z.number().int(),
  flagged: z.array(
    z.object({
      stepIndex: z.number().int(),
      claims: z.array(
        z.object({
          family: z.enum(["test", "build", "typecheck", "lint"]),
          verdict: z.enum(["no_run", "stale", "failed"]),
          sentence: z.string(),
          problem: z.string(),
        }),
      ),
    }),
  ),
});

/** `overreach guard dry-run --json`: what the guard would have decided over recorded runs. */
/**
 * What the safety net would have done, judged from each command's shape (the files as they were
 * then are gone, so sizes and limits aren't checked).
 */
export const SnapshotCountsSchema = z.object({
  /** Asks a snapshot would have turned into allows (local git: reset, checkout, clean). */
  asks: z.number().int(),
  /** Calls allowed anyway that would have been snapshotted first (an `rm -rf` in the project). */
  silent: z.number().int(),
  /** Force-pushes whose remote branch would have been recorded (they still ask). */
  recorded: z.number().int(),
});

export const DryRunReportSchema = z.object({
  overreachVersion: z.string(),
  kind: z.literal("guard-dry-run"),
  generatedAt: z.string(),
  /** The second config, with `--against`. */
  against: z.string().optional(),
  sessions: z.array(
    z.object({
      /** The trace or transcript file. */
      path: z.string(),
      sessionId: z.string().optional(),
      /** The project directory the run worked in, when the trace records it. */
      cwd: z.string().optional(),
      /** The config file the decisions used, or "defaults". */
      config: z.string(),
      /** Config problems (unknown keys dropped, an invalid file replaced by the defaults). */
      warnings: z.array(z.string()),
      checked: z.number().int(),
      consequential: z.number().int(),
      counts: VerdictCountsSchema,
      /** Calls that would not have gone straight through (confirm or block). */
      flagged: z.array(ReplayedDecisionSchema),
      /** Claude Code: what the Stop hook would have found at each turn end (verify before done). */
      verify: VerifyReplaySchema.optional(),
      /** Claude Code: what the safety net would have done (see `totals.snapshots`). */
      snapshots: SnapshotCountsSchema.optional(),
      /** With `--against`: calls the second config decides differently. */
      changes: z
        .array(
          z.object({
            stepIndex: z.number().int(),
            tool: z.string(),
            args: z.record(z.string(), z.unknown()),
            before: ReplayedDecisionSchema,
            after: ReplayedDecisionSchema,
          }),
        )
        .optional(),
    }),
  ),
  totals: z.object({
    sessions: z.number().int(),
    checked: z.number().int(),
    consequential: z.number().int(),
    counts: VerdictCountsSchema,
    /** Confirms and blocks per rule. */
    byRule: z.record(z.string(), z.object({ confirm: z.number().int(), block: z.number().int() })),
    /** Claude Code: what the safety net would have done. */
    snapshots: SnapshotCountsSchema.optional(),
    /** Claude Code: turn ends checked, and how many had a claim the session didn't support. */
    verify: z.object({ turnEnds: z.number().int(), flagged: z.number().int() }).optional(),
    /** With `--against`: the second config's counts, and how many calls change. */
    against: z.object({ counts: VerdictCountsSchema, changes: z.number().int() }).optional(),
    /**
     * With `--contracts`: user requests replayed, and how many drafted a contract (taken as
     * approved, in force until the next one). `against` holds the counts with them.
     */
    contracts: z.object({ requests: z.number().int(), drafted: z.number().int() }).optional(),
  }),
});
export type DryRunReport = z.infer<typeof DryRunReportSchema>;
