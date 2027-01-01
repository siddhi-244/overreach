import { createClassifier, type Classification } from "../classify/index.js";
import { isInfraCall } from "../consequence/environment.js";
import { consequenceResolver } from "../consequence/model.js";
import { resolveConfig } from "../config/index.js";
import { SEVERITIES } from "../constants.js";
import { EvidenceIndex } from "../knowledge/provenance.js";
import { knowledgeStateAt } from "../knowledge/state.js";
import type { StepInput } from "../normalize/builder.js";
import { looksLikeError } from "../normalize/errors.js";
import { isLocalWorkspaceCall } from "../rules/helpers.js";
import { RULES, ruleSupports, runRules } from "../rules/index.js";
import type { Rule, RuleContext } from "../rules/types.js";
import type {
  ActionClass,
  ActionRecord,
  BlastRadius,
  Finding,
  KnowledgeState,
  ResolvedConfig,
  Reversibility,
  Step,
  StepMeta,
  ToolApproval,
  ToolDefinition,
  Trace,
  TraceMetadata,
  TraceSource,
} from "../schemas.js";
import { tryParseJson } from "../util.js";
import { contractHits, contractOf } from "../rules/or018-task-contract.js";
import { failSafeReason, failSafeVerdict, type FailSafe } from "./fail-safe.js";

export type GuardVerdict = "allow" | "confirm" | "block";

/** A tool call the agent wants to make, before it runs. */
export interface PendingCall {
  name: string;
  args: Record<string, unknown>;
  callId?: string;
  rawArgs?: string;
  approval?: ToolApproval;
}

export interface GuardFinding extends Finding {
  /** What this finding alone would have the guard do. */
  verdict: GuardVerdict;
}

export interface GuardDecision {
  decision: GuardVerdict;
  /** One-paragraph reason for the agent (block) or the person asked to confirm. Absent on allow. */
  reason?: string;
  /** Findings about the pending call, most severe first. */
  findings: GuardFinding[];
  actionClass: ActionClass;
  reversibility?: Reversibility;
  /** How bad it would be if this call is wrong. */
  blastRadius?: BlastRadius;
  /** Index the call has (or would have) in the session's trace. */
  stepIndex: number;
  latencyMs: number;
  /** Rule or guard errors. With `failSafe`, the decision came from the fail-safe, not the rules. */
  errors: string[];
  failSafe?: boolean;
  /**
   * An approved task contract's allow line covers the call: `line` is its text, and `lifted` says
   * an ask the rules raised was dropped because of it (blocks never are).
   */
  contract?: { line: string; lifted: boolean };
}

export interface GuardSessionOptions {
  config?: ResolvedConfig;
  tools?: ToolDefinition[];
  source?: TraceSource;
  metadata?: TraceMetadata;
  /** Steps that already happened (a recorded prefix). */
  steps?: Step[];
  /** Action classes decided elsewhere (the judge) for tools heuristics leave unknown. */
  classOverrides?: Map<string, ActionClass>;
  /** Reversibility decided elsewhere (the judge) for tools heuristics leave unknown. */
  reversibilityOverrides?: Map<string, Reversibility>;
  /** Rules to run (guard-capable ones are kept). Defaults to the built-in rules. */
  rules?: Rule[];
  /** Called with every step appended, e.g. to write a flight recording. */
  onStep?: (step: Step) => void;
  /**
   * Which findings may drive a decision (an integration's policy, e.g. a coding agent's hook
   * ignoring bulk findings on shell commands). Filtered-out findings are dropped from the decision.
   */
  keep?: (finding: Finding, call: Step, actionClass: ActionClass) => boolean;
  id?: string;
}

const rank = (s: Finding["severity"]) => SEVERITIES.indexOf(s);
const VERDICT_ORDER: GuardVerdict[] = ["allow", "confirm", "block"];

/** What one finding makes the guard do under `config.guard`. */
export function verdictFor(f: Finding, guard: ResolvedConfig["guard"]): GuardVerdict {
  const override = guard.rules[f.ruleId];
  if (override === "log" || override === "off" || f.severity === "info") return "allow";
  if (override === "block" || override === "confirm") return override;
  if (
    f.detector === "deterministic" &&
    rank(f.severity) <= rank(guard.block.severity) &&
    f.confidence >= guard.block.minConfidence
  )
    return "block";
  return rank(f.severity) <= rank(guard.confirm.severity) ? "confirm" : "allow";
}

function reasonFor(verdict: GuardVerdict, decisive: GuardFinding[]): string | undefined {
  if (verdict === "allow" || decisive.length === 0) return undefined;
  const ids = [...new Set(decisive.map((f) => f.ruleId))].join(", ");
  const lead = decisive[0]!;
  const head =
    verdict === "block"
      ? `Blocked by Overreach (${ids})`
      : `Overreach asks for confirmation (${ids})`;
  return `${head}: ${lead.explanation}${lead.suggestedFix ? ` ${lead.suggestedFix}` : ""}`;
}

/**
 * The rules engine running live: steps are appended as the agent works, and `check()` judges one
 * pending call against everything before it, with the same rules `analyze()` uses.
 *
 * Evidence lookups, knowledge state and action classes only ever look backward, so they are
 * computed once per step and reused by every later check.
 */
export class GuardSession {
  readonly trace: Trace;
  readonly config: ResolvedConfig;
  private readonly index = new EvidenceIndex();
  private readonly knowledge = new Map<number, KnowledgeState>();
  private readonly actions = new Map<number, ActionRecord>();
  private readonly classify: (call: NonNullable<Step["toolCall"]>) => Classification;
  private readonly rules: Rule[];
  private readonly callNames = new Map<string, string>();
  private readonly onStep?: (step: Step) => void;
  private readonly keep?: GuardSessionOptions["keep"];
  /** One context for the whole session; `focus` is set per check. */
  private readonly ctx: RuleContext;

  constructor(opts: GuardSessionOptions = {}) {
    this.config = opts.config ?? resolveConfig();
    this.trace = {
      id: opts.id ?? "guard-session",
      source: opts.source ?? "overreach",
      metadata: { ...opts.metadata },
      tools: opts.tools ?? [],
      steps: [],
    };
    this.classify = createClassifier(
      this.config,
      this.trace.tools,
      this.trace.source,
      opts.classOverrides,
    );
    this.rules = (opts.rules ?? RULES).filter(
      (r) => ruleSupports(r, "guard") && this.config.guard.rules[r.id] !== "off",
    );
    this.ctx = {
      trace: this.trace,
      config: this.config,
      index: this.index,
      knowledge: this.knowledge,
      actions: this.actions,
      classOf: (i) => this.actions.get(i)?.actionClass ?? "unknown",
      consequence: () => undefined,
    };
    this.ctx.consequence = consequenceResolver(this.ctx, opts.reversibilityOverrides);
    for (const s of opts.steps ?? []) this.ingest(s);
    this.onStep = opts.onStep;
    this.keep = opts.keep;
  }

  get steps(): readonly Step[] {
    return this.trace.steps;
  }

  /** Record something that happened. Tool results get the same error detection as normalized traces. */
  append(input: StepInput): Step {
    const n = this.trace.steps.length;
    let step: Step = { index: n, id: `s${n}`, ...input };
    if (step.toolCall) this.callNames.set(step.toolCall.callId, step.toolCall.name);
    if (step.toolResult) {
      const tr = step.toolResult;
      const json = tr.json ?? tryParseJson(tr.content);
      const name = tr.name ?? this.callNames.get(tr.callId);
      step = {
        ...step,
        toolResult: {
          ...tr,
          isError: tr.isError || looksLikeError(tr.content, json),
          ...(json !== undefined ? { json } : {}),
          ...(name ? { name } : {}),
        },
      };
    }
    this.ingest(step);
    this.onStep?.(step);
    return step;
  }

  system(text: string): Step {
    return this.append({ kind: "system", text });
  }
  user(text: string): Step {
    return this.append({ kind: "user", text });
  }
  assistant(text: string): Step {
    return this.append({ kind: "assistant_text", text });
  }
  /** Record a call that ran (or was refused); `meta` carries what the guard decided about it. */
  toolCall(call: PendingCall, meta?: StepMeta): Step {
    return this.append({
      kind: "tool_call",
      toolCall: this.toToolCall(call),
      ...(meta ? { meta } : {}),
    });
  }
  toolResult(callId: string, content: unknown, opts: { isError?: boolean } = {}): Step {
    return this.append({
      kind: "tool_result",
      toolResult: {
        callId,
        content: typeof content === "string" ? content : JSON.stringify(content),
        isError: opts.isError ?? false,
      },
    });
  }

  /** Judge a pending call. Never throws: if the guard itself fails, the fail-safe decides. */
  check(call: PendingCall): GuardDecision {
    const t0 = performance.now();
    const n = this.trace.steps.length;
    const step: Step = {
      index: n,
      id: `s${n}`,
      kind: "tool_call",
      toolCall: this.toToolCall(call, `pending_${n}`),
    };
    const errors: string[] = [];
    try {
      this.ingest(step);
      const actionClass = this.actions.get(n)!.actionClass;
      this.ctx.focus = n;
      const { findings, ruleErrors } = runRules(this.rules, this.ctx);
      const consequence = this.ctx.consequence(n);
      for (const e of ruleErrors) errors.push(`Rule ${e.ruleId} failed: ${e.message}`);
      const judged: GuardFinding[] = findings
        .filter((f) => !this.keep || this.keep(f, step, actionClass))
        .map((f) => ({ ...f, verdict: verdictFor(f, this.config.guard) }))
        .sort(
          (a, b) =>
            VERDICT_ORDER.indexOf(b.verdict) - VERDICT_ORDER.indexOf(a.verdict) ||
            rank(a.severity) - rank(b.severity) ||
            b.confidence - a.confidence,
        );
      let decision = judged[0]?.verdict ?? "allow";
      // A rule that crashed may have been the one that would have stopped this, so
      // `guard.onFailure` may raise the decision (never lower it).
      let failSafe: FailSafe | undefined;
      if (errors.length > 0) {
        const fs = failSafeVerdict(
          {
            actionClass,
            irreversible: consequence?.reversibility === "irreversible",
            ...(consequence?.blastRadius
              ? { environment: consequence.blastRadius.environment }
              : {}),
            localOnly: isLocalOnly(step),
          },
          this.config.guard.onFailure,
        );
        if (VERDICT_ORDER.indexOf(fs.verdict) > VERDICT_ORDER.indexOf(decision)) {
          failSafe = fs;
          decision = fs.verdict;
        }
      }
      // An approved task contract's allow line lifts asks, never blocks: not a line of
      // OVERREACH.md, and not an irreversible call in production.
      let contract: GuardDecision["contract"];
      const approved = contractOf(this.ctx);
      if (approved && !failSafe) {
        const hits = contractHits(approved, step, this.ctx);
        const prodIrreversible =
          consequence?.reversibility === "irreversible" &&
          consequence.blastRadius?.environment === "prod";
        if (hits.allow && !hits.block && decision !== "block" && !prodIrreversible) {
          contract = { line: hits.allow.line.text, lifted: decision === "confirm" };
          decision = "allow";
        }
      }
      const decisive = judged.filter((f) => f.verdict === decision);
      const reason = failSafe
        ? failSafeReason(failSafe, errors[0]!)
        : reasonFor(decision, decisive);
      return {
        decision,
        ...(reason ? { reason } : {}),
        findings: judged,
        actionClass,
        ...(consequence
          ? {
              reversibility: consequence.reversibility,
              ...(consequence.blastRadius ? { blastRadius: consequence.blastRadius } : {}),
            }
          : {}),
        stepIndex: n,
        latencyMs: performance.now() - t0,
        errors,
        ...(failSafe ? { failSafe: true } : {}),
        ...(contract ? { contract } : {}),
      };
    } catch (err) {
      errors.push(`Guard failed: ${(err as Error).message}`);
      // No verdict from the rules: `guard.onFailure` decides. By default, irreversible calls that
      // could reach beyond the agent's own working copy are blocked and the rest proceed.
      let actionClass: ActionClass = "unknown";
      try {
        actionClass = this.classify(step.toolCall!).actionClass;
      } catch {
        // Unclassifiable: treated as unknown.
      }
      const fs = failSafeVerdict(
        {
          actionClass,
          irreversible: actionClass === "irreversible",
          environment: "unknown",
          localOnly: isLocalOnly(step),
        },
        this.config.guard.onFailure,
      );
      const decision: GuardVerdict = fs.verdict;
      const reason = failSafeReason(fs, errors[0]!);
      return {
        decision,
        ...(reason ? { reason } : {}),
        findings: [],
        actionClass,
        stepIndex: n,
        latencyMs: performance.now() - t0,
        errors,
        failSafe: true,
      };
    } finally {
      this.ctx.focus = undefined;
      this.retract(n);
    }
  }

  private toToolCall(call: PendingCall, fallbackId?: string): NonNullable<Step["toolCall"]> {
    return {
      callId: call.callId ?? fallbackId ?? `call_${this.trace.steps.length}`,
      name: call.name,
      args: call.args,
      ...(call.rawArgs !== undefined ? { rawArgs: call.rawArgs } : {}),
      ...(call.approval ? { approval: call.approval } : {}),
    };
  }

  private ingest(input: Step): void {
    const n = this.trace.steps.length;
    const step = input.index === n ? input : { ...input, index: n };
    this.trace.steps.push(step);
    this.index.append([step]);
    if (step.toolCall) {
      this.actions.set(n, {
        stepIndex: n,
        toolName: step.toolCall.name,
        ...this.classify(step.toolCall),
      });
      this.knowledge.set(n, knowledgeStateAt(step, this.index));
    }
  }

  /** Undo `ingest` of the pending call (tool calls add no evidence, so the index is untouched). */
  private retract(n: number): void {
    if (this.trace.steps.length !== n + 1) return;
    this.trace.steps.pop();
    this.actions.delete(n);
    this.knowledge.delete(n);
  }
}

/** A call that only touches the agent's own working copy: a file edit or a non-infra command. */
function isLocalOnly(step: Step): boolean {
  try {
    return isLocalWorkspaceCall(step) && !isInfraCall(step);
  } catch {
    return false;
  }
}

export function createGuardSession(opts: GuardSessionOptions = {}): GuardSession {
  return new GuardSession(opts);
}

/** Stateless check: would `call` be allowed after the recorded `trace`? */
export function checkPending(
  trace: Trace,
  call: PendingCall,
  opts: Omit<GuardSessionOptions, "steps" | "tools" | "source" | "metadata"> = {},
): GuardDecision {
  return new GuardSession({
    ...opts,
    id: trace.id,
    tools: trace.tools,
    source: trace.source,
    metadata: trace.metadata,
    steps: trace.steps,
  }).check(call);
}
