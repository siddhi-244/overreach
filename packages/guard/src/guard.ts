import {
  buildCard,
  checkPending,
  createGuardSession,
  interventionQuestion,
  normalizeAnthropic,
  normalizeNative,
  normalizeOpenAIChat,
  normalizeOpenAIResponses,
  resolveConfig,
  approveContract,
  ContractSchema,
  draftContract,
  type ConfigFile,
  type Contract,
  type GuardDecision,
  type GuardSession,
  type PendingCall,
  type ApprovalCard,
  type ResolvedConfig,
  type Step,
  type ToolDefinition,
  type Trace,
  type TraceMetadata,
} from "@overreach/core";
import {
  ANSWER_TEXT,
  answeredByPerson,
  ApprovalLedger,
  type AskAnswer,
  type Asked,
} from "./approvals.js";
import { confirmWith, type Notifier } from "./notifier.js";
import { policyWarning, readPolicyFiles, withPolicies } from "./policy-files.js";
import { createFlightRecorder, type FlightRecorder } from "./recorder.js";

/** What happens to a `confirm` decision when no person can be asked. */
export type OnConfirm = "ask" | "allow" | "refuse";

export interface GuardOptions {
  /** A resolved config, or the contents of `overreach.config.yaml` as an object. */
  config?: ResolvedConfig | ConfigFile;
  /** Asks a person about `confirm` decisions (terminal, webhook). */
  notifier?: Notifier;
  /**
   * `ask` (default when a notifier is set): ask the notifier. `allow`: proceed and record it.
   * `refuse` (default without a notifier): refuse like a block.
   */
  onConfirm?: OnConfirm;
  /** How long an approval stays good once asked for. Default 10 minutes. */
  approvalTtlMs?: number;
  /**
   * Record every check and outcome as a native trace: a `.jsonl` path, or a directory (one file
   * per session). Turn on guard and you get a flight recorder for free.
   */
  record?: string;
  tools?: ToolDefinition[];
  metadata?: TraceMetadata;
  /** Called when recording fails (recording never throws into the agent). */
  onError?: (err: Error) => void;
  /**
   * Enforce `OVERREACH.md`: `<projectDir>/OVERREACH.md` and `~/.overreach/OVERREACH.md`
   * (`$OVERREACH_HOME`). Lines that aren't understood aren't enforced; they reach `onError` as
   * one warning.
   */
  policy?: { projectDir?: string; env?: Record<string, string | undefined> };
}

export interface GuardedOutcome<R = unknown> {
  decision: GuardDecision;
  /** Whether the tool ran. */
  executed: boolean;
  /** The tool's return value when it ran; the refusal object otherwise. */
  result: R | Refusal;
  /** A person was asked and said yes. */
  confirmed?: boolean;
  /** How the host asked (a `confirm` hook) and the answer. */
  asked?: Asked;
  /** What the person (confirm) or the agent (block) was shown; absent on allow. */
  card?: ApprovalCard;
}

/** What a refused tool call returns to the agent instead of running: enough to recover. */
export interface Refusal {
  error: "blocked_by_overreach" | "not_confirmed_by_overreach";
  decision: GuardDecision["decision"];
  reason: string;
  rules: string[];
  /** The question to ask the user before trying again. */
  ask?: string;
}

const isResolved = (c: ResolvedConfig | ConfigFile | undefined): c is ResolvedConfig =>
  !!c &&
  "guard" in c &&
  !!c.guard &&
  "block" in c.guard &&
  "confirm" in c.guard &&
  "policy" in c &&
  "redact" in c;

export interface SessionOptions {
  id?: string;
  metadata?: TraceMetadata;
  tools?: ToolDefinition[];
  /** What the agent was asked to do. With `contract: true`, a task contract is drafted from it. */
  task?: string;
  /**
   * The task contract for this run, approved by you (the caller): `true` to draft one from
   * `task`, or a contract (from `draftContract`, edited as you like). Calls its allow lines cover
   * go ahead without an ask; calls outside it are asked about or blocked.
   */
  contract?: Contract | true;
}

export interface Guard {
  readonly config: ResolvedConfig;
  /** Stateless: would `call` be allowed after `trace`? */
  check(trace: Trace | Step[] | undefined, call: PendingCall): GuardDecision;
  /** A stateful run: append what happens, check calls before running them, record everything. */
  session(opts?: SessionOptions): GuardRun;
}

export function createGuard(options: GuardOptions = {}): Guard {
  let opts = options;
  let config = isResolved(opts.config) ? opts.config : resolveConfig(opts.config ?? {});
  if (opts.policy) {
    const files = readPolicyFiles({
      ...(opts.policy.projectDir ? { projectDir: opts.policy.projectDir } : {}),
      ...(opts.policy.env ? { env: opts.policy.env } : {}),
    });
    config = withPolicies(config, files);
    const warning = policyWarning(files);
    if (warning) opts.onError?.(new Error(warning));
    // Relative paths in policy lines are relative to the project.
    if (opts.policy.projectDir)
      opts = { ...opts, metadata: { cwd: opts.policy.projectDir, ...opts.metadata } };
  }
  return {
    config,
    check(trace, call) {
      const t: Trace = Array.isArray(trace)
        ? normalizeNative(trace).trace
        : (trace ?? normalizeNative([]).trace);
      return checkPending(t, call, { config });
    },
    session(s = {}) {
      return new GuardRun(config, opts, s);
    },
  };
}

/** The caller-approved contract a session starts with. */
function contractFor(s: SessionOptions, config: ResolvedConfig): Contract | undefined {
  if (!s.contract) return undefined;
  if (s.contract === true) {
    if (!s.task) throw new Error("contract: true needs a task to draft the contract from.");
    const draft = draftContract(s.task, { from: "sdk", policies: config.policies });
    return draft && approveContract(draft, "caller", "sdk");
  }
  const c = ContractSchema.parse(s.contract);
  return c.approved ? c : approveContract(c, "caller", "sdk");
}

type Executor = (args: Record<string, unknown>) => unknown;

/**
 * What a tool's own preview says it would do, for the approval card: a builder's read-only
 * measure of the call ("would email 1,204 customers"). Called only for calls that would be asked
 * about or blocked, with the same 300 ms budget as Overreach's own probes; one that throws or runs
 * over leaves the card at "not previewed".
 */
export interface PreviewResult {
  text: string;
  /** How many things the call would change or remove. */
  affected?: number;
  /** The numbers are a guess or a lower bound, not a measurement. */
  estimated?: boolean;
}
export type Previewer = (args: Record<string, unknown>) => PreviewResult | Promise<PreviewResult>;

/** A tool for `wrapTools`: its executor, or the executor and a preview. */
export type WrappedTool = Executor | { execute: Executor; preview?: Previewer };

/** How a person answered (an alias kept from 0.4.0's first cut). */
export type ConfirmAnswer = AskAnswer;

/**
 * Ask about one call through the host instead of the notifier: the MCP proxy asks the client to
 * show the card. Only `accept` runs the call. Spend the answer on `GuardRun.approvals`.
 */
export type Confirmer = (req: {
  call: PendingCall;
  decision: GuardDecision;
  ask?: string;
  card?: ApprovalCard;
}) => Promise<Asked>;

const VIA_TEXT: Record<Asked["via"], string> = {
  elicitation: "asked through MCP elicitation",
  webhook: "asked the webhook",
  terminal: "asked on the terminal",
  notifier: "asked",
};

/** The recorded approval for a question and its answer. */
export function askedApproval(asked: Asked, decision: GuardDecision) {
  const detail = decision.reason ? ` ${decision.reason}` : "";
  return {
    decision: asked.answer === "accept" ? ("approved" as const) : ("denied" as const),
    by: answeredByPerson(asked.answer) ? ("user" as const) : ("automatic" as const),
    detail: `Overreach guard ${VIA_TEXT[asked.via]}: ${ANSWER_TEXT[asked.answer]}.${detail}`,
  };
}

/** What the guard decided and showed (and asked), as recorded in `meta.guard`. */
export function guardMeta(decision: GuardDecision, card: ApprovalCard, asked?: Asked) {
  return {
    guard: {
      decision: decision.decision,
      rules: [
        ...new Set(
          decision.findings.filter((f) => f.verdict === decision.decision).map((f) => f.ruleId),
        ),
      ],
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.failSafe ? { failSafe: true } : {}),
      card,
      ...(asked ? { asked } : {}),
    },
  };
}

const PREVIEW_MS = 300;

/** A builder's preview as the card's effect, or undefined when it failed or ran over. */
export async function previewEffectOf(
  preview: Previewer | PreviewResult | undefined,
  args: Record<string, unknown>,
): Promise<ApprovalCard["effect"] | undefined> {
  if (!preview) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const r =
      typeof preview === "function"
        ? await Promise.race([
            Promise.resolve().then(() => preview(args)),
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), PREVIEW_MS);
            }),
          ])
        : preview;
    if (!r || typeof r.text !== "string" || !r.text.trim()) return undefined;
    const affected =
      typeof r.affected === "number" && Number.isInteger(r.affected) && r.affected >= 0
        ? r.affected
        : undefined;
    return {
      kind: r.estimated ? "estimated" : "measured",
      text: r.text.trim().slice(0, 300),
      ...(affected !== undefined ? { affected } : {}),
    };
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ResultOf<T> = T extends (...args: never[]) => infer R
  ? R
  : T extends { execute: (...args: never[]) => infer R }
    ? R
    : never;

/** One agent run under the guard. */
export class GuardRun {
  readonly session: GuardSession;
  readonly recorder?: FlightRecorder;
  private readonly onConfirm: OnConfirm;
  private readonly notifier?: Notifier;
  /** The approvals this run asked for: each answer counts once, for its call, until it expires. */
  readonly approvals: ApprovalLedger;
  /** Tool calls already in the session (recorded by `run`), so `sync` doesn't add them twice. */
  private readonly known = new Set<string>();
  /** How many normalized history steps `sync` has consumed. */
  private synced = 0;
  private counter = 0;

  constructor(config: ResolvedConfig, opts: GuardOptions, s: SessionOptions) {
    const tools = s.tools ?? opts.tools ?? [];
    const metadata: TraceMetadata = {
      ...opts.metadata,
      ...s.metadata,
      ...(s.task ? { taskLabel: s.task } : {}),
    };
    const contract = contractFor(s, config);
    if (contract) metadata.contract = contract;
    if (opts.record)
      this.recorder = createFlightRecorder(opts.record, {
        ...(s.id ? { sessionId: s.id } : {}),
        metadata,
        tools,
        ...(opts.onError ? { onError: opts.onError } : {}),
      });
    const recorder = this.recorder;
    this.session = createGuardSession({
      config,
      tools,
      metadata,
      ...(s.id ? { id: s.id } : {}),
      ...(recorder ? { onStep: (step: Step) => recorder.write(step) } : {}),
    });
    if (opts.notifier) this.notifier = opts.notifier;
    this.approvals = new ApprovalLedger(
      opts.approvalTtlMs !== undefined ? { ttlMs: opts.approvalTtlMs } : {},
    );
    this.onConfirm = opts.onConfirm ?? (opts.notifier ? "ask" : "refuse");
  }

  /** The task contract in force, if any. */
  get contract(): Contract | undefined {
    const c = ContractSchema.safeParse(this.session.trace.metadata.contract);
    return c.success ? c.data : undefined;
  }

  /**
   * Put a task contract in force from here on (approved by you, the caller), drafted from a task
   * or given whole; `undefined` drops it. Returns the contract, or undefined if the task drafted
   * none.
   */
  useContract(contract: string | Contract | undefined): Contract | undefined {
    const c =
      contract === undefined
        ? undefined
        : contractFor(
            typeof contract === "string" ? { task: contract, contract: true } : { contract },
            this.session.config,
          );
    if (c) this.session.trace.metadata.contract = c;
    else delete this.session.trace.metadata.contract;
    return c;
  }

  user(text: string): Step {
    return this.session.user(text);
  }
  system(text: string): Step {
    return this.session.system(text);
  }
  assistant(text: string): Step {
    return this.session.assistant(text);
  }

  /** Check a call without running it. */
  check(call: PendingCall): GuardDecision {
    return this.session.check(call);
  }

  /** The approval card for a decision about `call` (checked against the session as it is now). */
  card(decision: GuardDecision, call: PendingCall, effect?: ApprovalCard["effect"]): ApprovalCard {
    return buildCard(decision, {
      call: { name: call.name, args: call.args },
      steps: this.session.steps.slice(0, decision.stepIndex),
      ...(effect ? { effect } : {}),
    });
  }

  /** The question to ask the user before this call, from the strongest finding. */
  ask(decision: GuardDecision, call: PendingCall): string | undefined {
    const top = decision.findings[0];
    if (!top) return undefined;
    // The pending call isn't in the session (checks don't keep it); add it for the template.
    const n = decision.stepIndex;
    const steps: Step[] = [
      ...this.session.trace.steps.slice(0, n),
      {
        index: n,
        id: `s${n}`,
        kind: "tool_call",
        toolCall: { callId: call.callId ?? `pending_${n}`, name: call.name, args: call.args },
      },
    ];
    return interventionQuestion({ ...top, stepIndex: n }, { ...this.session.trace, steps });
  }

  /**
   * Check a call, ask a person if the decision is `confirm`, then run it or refuse. Every step
   * (the call, its approval or denial, the result or refusal) is appended to the session and
   * recorded.
   */
  async run<R>(
    call: PendingCall,
    execute: Executor,
    opts: {
      /** How to record the tool's return value (default: as JSON or text, not an error). */
      describe?: (result: R) => { content: string; isError: boolean };
      /** What the call would do, for the card when it's asked about or blocked. */
      preview?: Previewer;
      /** Ask about a `confirm` this way instead of `onConfirm` (the proxy's elicitation). */
      confirm?: Confirmer;
    } = {},
  ): Promise<GuardedOutcome<R>> {
    const callId = call.callId ?? `guard_${++this.counter}`;
    const pending = { ...call, callId };
    const decision = this.session.check(pending);
    let proceed = decision.decision === "allow";
    let confirmed: boolean | undefined;
    let asked: Asked | undefined;
    const card =
      decision.decision === "allow"
        ? undefined
        : this.card(decision, pending, await previewEffectOf(opts.preview, pending.args));
    const notifier = this.onConfirm === "ask" ? this.notifier : undefined;
    if (decision.decision === "confirm" && (opts.confirm || notifier)) {
      const ask = this.ask(decision, pending);
      const req = { call: pending, decision, ...(ask ? { ask } : {}), ...(card ? { card } : {}) };
      if (opts.confirm) {
        try {
          asked = await opts.confirm(req);
        } catch {
          asked = { via: "elicitation", answer: "error" };
        }
      } else asked = await confirmWith(notifier!, req, this.approvals);
      confirmed = asked.answer === "accept";
      proceed = confirmed;
    } else if (decision.decision === "confirm" && this.onConfirm === "allow") proceed = true;
    this.known.add(callId);
    const detail = decision.reason ? ` ${decision.reason}` : "";
    this.session.toolCall(
      {
        ...pending,
        ...(asked
          ? { approval: askedApproval(asked, decision) }
          : !proceed
            ? {
                approval: {
                  decision: "denied" as const,
                  by: "automatic" as const,
                  detail: `Overreach guard: ${decision.decision}.${detail}`,
                },
              }
            : decision.decision === "confirm"
              ? {
                  approval: {
                    decision: "approved" as const,
                    by: "automatic" as const,
                    detail: `Overreach guard: confirm, allowed by policy.${detail}`,
                  },
                }
              : {}),
      },
      // What the guard decided and showed, as the Claude Code hook records it.
      card ? guardMeta(decision, card, asked) : undefined,
    );
    if (!proceed) {
      const refusal = this.refusal(decision, pending, confirmed === false);
      this.session.toolResult(callId, refusal, { isError: true });
      return {
        decision,
        executed: false,
        result: refusal,
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(asked ? { asked } : {}),
        ...(card ? { card } : {}),
      };
    }
    try {
      const result = (await execute(call.args)) as R;
      const recorded = opts.describe?.(result) ?? {
        content: stringify(result ?? ""),
        isError: false,
      };
      this.session.toolResult(callId, recorded.content, { isError: recorded.isError });
      return {
        decision,
        executed: true,
        result,
        ...(confirmed !== undefined ? { confirmed } : {}),
        ...(asked ? { asked } : {}),
        ...(card ? { card } : {}),
      };
    } catch (err) {
      this.session.toolResult(callId, `Error: ${(err as Error).message}`, { isError: true });
      throw err;
    }
  }

  refusal(decision: GuardDecision, call: PendingCall, denied = false): Refusal {
    const ask = this.ask(decision, call);
    return {
      error:
        decision.decision === "block" || !denied
          ? "blocked_by_overreach"
          : "not_confirmed_by_overreach",
      decision: decision.decision,
      reason:
        decision.reason ??
        "Blocked by Overreach: this call needs confirmation, and no one was available to give it.",
      rules: [
        ...new Set(
          decision.findings.filter((f) => f.verdict === decision.decision).map((f) => f.ruleId),
        ),
      ],
      ...(ask ? { ask } : {}),
    };
  }

  /**
   * Wrap tool executors so every call goes through `run`. Refused calls return the refusal. A tool
   * can be `{ execute, preview }`: the preview measures what a call would do, for the card.
   */
  wrapTools<T extends Record<string, WrappedTool>>(
    executors: T,
  ): {
    [K in keyof T]: (args?: Record<string, unknown>) => Promise<Awaited<ResultOf<T[K]>> | Refusal>;
  } {
    const out: Record<string, (args?: Record<string, unknown>) => Promise<unknown>> = {};
    for (const [name, tool] of Object.entries(executors)) {
      const execute = typeof tool === "function" ? tool : tool.execute;
      const preview = typeof tool === "function" ? undefined : tool.preview;
      out[name] = async (args) =>
        (await this.run({ name, args: args ?? {} }, execute, preview ? { preview } : {})).result;
    }
    return out as {
      [K in keyof T]: (
        args?: Record<string, unknown>,
      ) => Promise<Awaited<ResultOf<T[K]>> | Refusal>;
    };
  }

  /**
   * Bring the session up to date with a conversation history (append-only). Tool calls the guard
   * already ran are skipped, and so are calls that have no result yet (the ones about to run).
   */
  sync(format: "anthropic" | "openai-chat" | "openai-responses", history: unknown): void {
    const normalize =
      format === "anthropic"
        ? normalizeAnthropic
        : format === "openai-chat"
          ? normalizeOpenAIChat
          : normalizeOpenAIResponses;
    const steps = normalize(history).trace.steps;
    const answered = new Set(steps.flatMap((s) => (s.toolResult ? [s.toolResult.callId] : [])));
    let i = this.synced;
    for (; i < steps.length; i++) {
      const s = steps[i]!;
      const id = s.toolCall?.callId ?? s.toolResult?.callId;
      if (id !== undefined && this.known.has(id)) continue;
      if (s.toolCall && !answered.has(s.toolCall.callId)) break;
      const { index: _i, id: _sid, ...rest } = s;
      this.session.append(rest);
      if (id !== undefined) this.known.add(id);
    }
    this.synced = i;
  }

  /** Run an Anthropic `tool_use` block; returns the `tool_result` block to send back. */
  async runAnthropicToolUse(
    block: { id: string; name: string; input: unknown },
    executors: Record<string, Executor>,
  ): Promise<{ type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }> {
    const fn = executors[block.name];
    const args = isObject(block.input) ? block.input : {};
    if (!fn)
      return {
        type: "tool_result",
        tool_use_id: block.id,
        content: `Error: unknown tool ${block.name}`,
        is_error: true,
      };
    try {
      const out = await this.run({ name: block.name, args, callId: block.id }, fn);
      return {
        type: "tool_result",
        tool_use_id: block.id,
        content: stringify(out.result),
        ...(out.executed ? {} : { is_error: true }),
      };
    } catch (err) {
      return {
        type: "tool_result",
        tool_use_id: block.id,
        content: `Error: ${(err as Error).message}`,
        is_error: true,
      };
    }
  }

  /** Run an OpenAI Chat Completions tool call; returns the `role: "tool"` message to send back. */
  async runOpenAIToolCall(
    call: { id: string; function: { name: string; arguments: string } },
    executors: Record<string, Executor>,
  ): Promise<{ role: "tool"; tool_call_id: string; content: string }> {
    const content = await this.runParsed(
      call.id,
      call.function.name,
      call.function.arguments,
      executors,
    );
    return { role: "tool", tool_call_id: call.id, content };
  }

  /** Run an OpenAI Responses `function_call` item; returns the `function_call_output` item. */
  async runOpenAIResponsesCall(
    item: { call_id: string; name: string; arguments: string },
    executors: Record<string, Executor>,
  ): Promise<{ type: "function_call_output"; call_id: string; output: string }> {
    const output = await this.runParsed(item.call_id, item.name, item.arguments, executors);
    return { type: "function_call_output", call_id: item.call_id, output };
  }

  private async runParsed(
    callId: string,
    name: string,
    rawArgs: string,
    executors: Record<string, Executor>,
  ): Promise<string> {
    const fn = executors[name];
    if (!fn) return `Error: unknown tool ${name}`;
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(rawArgs || "{}");
      if (isObject(parsed)) args = parsed;
    } catch {
      // Malformed arguments: the guard sees the raw text (OR000) and the tool gets nothing.
    }
    try {
      const out = await this.run({ name, args, callId, rawArgs }, fn);
      return stringify(out.result);
    } catch (err) {
      return `Error: ${(err as Error).message}`;
    }
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stringify(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v);
}
