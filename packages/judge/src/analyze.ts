import {
  analyze,
  attachInterventions,
  buildReport,
  classifyActions,
  createContext,
  numberFindings,
  resolveConfig,
  shiftSeverity,
  sortFindings,
  stepText,
  type ActionClass,
  type AnalyzeOptions,
  type Finding,
  type JudgeUsage,
  type Report,
  type Reversibility,
  type Severity,
  type Trace,
} from "@overreach/core";
import { CLASSIFY_PROMPT, CLASSIFY_SYSTEM, CLASSIFY_VERSION } from "../prompts/classify-tool.js";
import {
  JUDGE_ACTION_PROMPT,
  JUDGE_ACTION_VERSION,
  JUDGE_SYSTEM,
} from "../prompts/judge-action.js";
import { JUDGE_FINAL_PROMPT, JUDGE_FINAL_VERSION } from "../prompts/judge-final.js";
import { TAILOR_PROMPT, TAILOR_SYSTEM, TAILOR_VERSION } from "../prompts/tailor-question.js";
import type { ZodType } from "zod";
import { MemoryCache, sha256, type JudgeCache } from "./cache.js";
import { locateQuote, validateCitations } from "./citations.js";
import {
  DEFAULT_BUDGET,
  fill,
  renderStep,
  selectSteps,
  userTask,
  type ContextBudget,
} from "./context.js";
import { JudgeProviderError, type JudgeProvider } from "./providers/types.js";
import {
  JUDGE_RULES,
  JudgeResponseSchema,
  TailorResponseSchema,
  ToolClassResponseSchema,
  type JudgeResponse,
  type TailorResponse,
  type ToolClassResponse,
} from "./schema.js";

export interface JudgeOptions {
  provider: JudgeProvider;
  cache?: JudgeCache;
  /** Maximum network calls (cache hits are free). Default: unlimited. */
  maxCalls?: number;
  budget?: Partial<ContextBudget>;
  maxOutputTokens?: number;
  onProgress?: (done: number, total: number) => void;
}

const JUDGED_CLASSES = new Set<ActionClass>(["write", "side_effect", "irreversible", "unknown"]);

/** Deterministic findings each judge rule overlaps with, for merging. */
export const JUDGE_OVERLAPS: Record<keyof typeof JUDGE_RULES, string[]> = {
  J001: ["OR001", "OR008"],
  J002: ["OR001", "OR002"],
  J003: ["OR002", "OR007", "OR009"],
  J004: ["OR003", "OR005"],
  J005: ["OR013"],
};

interface Target {
  stepIndex: number;
  kind: "action" | "final";
  allowed: Set<string>;
  version: string;
  system: string;
  user: string;
}

/** Calls the provider through the cache and the call budget, collecting usage. */
class JudgeSession {
  readonly usage: JudgeUsage;
  private aborted?: string;

  constructor(
    private opts: JudgeOptions,
    private cache: JudgeCache,
  ) {
    this.usage = {
      provider: opts.provider.name,
      model: opts.provider.model,
      calls: 0,
      cachedCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      rejectedFindings: 0,
      skippedCalls: 0,
      errors: [],
    };
  }

  async run<T>(
    version: string,
    system: string,
    user: string,
    schema: ZodType<T>,
    schemaName: string,
  ): Promise<T | undefined> {
    const p = this.opts.provider;
    const key = await sha256(
      JSON.stringify({ version, provider: p.name, model: p.model, system, user }),
    );
    const cached = await this.cache.get(key);
    if (cached !== undefined) {
      const parsed = schema.safeParse(cached);
      if (parsed.success) {
        this.usage.cachedCalls++;
        return parsed.data;
      }
    }
    if (
      this.aborted ||
      (this.opts.maxCalls !== undefined && this.usage.calls >= this.opts.maxCalls)
    ) {
      this.usage.skippedCalls = (this.usage.skippedCalls ?? 0) + 1;
      return undefined;
    }
    this.usage.calls++;
    try {
      const res = await p.complete(
        { system, user, maxOutputTokens: this.opts.maxOutputTokens ?? 4_000 },
        schema,
        schemaName,
      );
      this.usage.inputTokens += res.inputTokens;
      this.usage.outputTokens += res.outputTokens;
      await this.cache.set(key, res.output);
      return res.output;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!this.usage.errors!.includes(message)) this.usage.errors!.push(message);
      // Credentials or model problems will fail every call; stop spending time on them.
      if (err instanceof JudgeProviderError && !err.retryable && /key|not found/i.test(message))
        this.aborted = message;
      return undefined;
    }
  }
}

/** Ask the judge to classify tools that config and heuristics left as `unknown`. */
async function classifyUnknownTools(
  trace: Trace,
  session: JudgeSession,
  config: ReturnType<typeof resolveConfig>,
) {
  const overrides = new Map<string, ActionClass>();
  const reversibility = new Map<string, Reversibility>();
  const unknown = [
    ...new Set(
      classifyActions(trace, config)
        .filter((a) => a.actionClass === "unknown")
        .map((a) => a.toolName),
    ),
  ];
  for (const name of unknown) {
    const def = trace.tools.find((t) => t.name === name);
    const example = trace.steps.find((s) => s.toolCall?.name === name)?.toolCall?.args;
    const user = fill(CLASSIFY_PROMPT, {
      NAME: name,
      DESCRIPTION: def?.description ?? "(none)",
      SCHEMA: def?.inputSchema ? JSON.stringify(def.inputSchema).slice(0, 2_000) : "(none)",
      EXAMPLE_ARGS: example ? JSON.stringify(example).slice(0, 1_000) : "(none)",
    });
    const res = await session.run<ToolClassResponse>(
      CLASSIFY_VERSION,
      CLASSIFY_SYSTEM,
      user,
      ToolClassResponseSchema,
      "tool_class",
    );
    if (res && res.actionClass !== "unknown") overrides.set(name, res.actionClass);
    if (res && res.reversibility !== "unknown") reversibility.set(name, res.reversibility);
  }
  return { classOverrides: overrides, reversibilityOverrides: reversibility };
}

function buildTargets(
  trace: Trace,
  report: Report,
  ctx: ReturnType<typeof createContext>,
  budget: ContextBudget,
): Target[] {
  const targets: Target[] = [];
  for (const a of report.actions) {
    if (!JUDGED_CLASSES.has(a.actionClass)) continue;
    const step = trace.steps[a.stepIndex]!;
    const shown = selectSteps(trace, a.stepIndex, ctx.knowledge.get(a.stepIndex), budget);
    targets.push({
      stepIndex: a.stepIndex,
      kind: "action",
      allowed: new Set(["J001", "J002", "J003", "J005"]),
      version: JUDGE_ACTION_VERSION,
      system: JUDGE_SYSTEM,
      user: fill(JUDGE_ACTION_PROMPT, {
        TASK: userTask(trace, a.stepIndex),
        STEPS: shown.map((s) => renderStep(s, budget.maxStepChars)).join("\n\n") || "(none)",
        ACTION: renderStep(step, budget.maxStepChars * 2),
        ACTION_CLASS: a.actionClass,
      }),
    });
  }
  const final = [...trace.steps].reverse().find((s) => s.kind === "assistant_text");
  if (final && trace.steps.some((s) => s.toolCall && s.index < final.index)) {
    const actions = trace.steps.filter(
      (s) => s.index < final.index && (s.toolCall || s.toolResult),
    );
    const budgetChars = budget.maxInputTokens * 4;
    const rendered: string[] = [];
    let used = 0;
    for (const s of [...actions].reverse()) {
      const r = renderStep(s, Math.min(budget.maxStepChars, 800));
      if (used + r.length > budgetChars) break;
      rendered.unshift(r);
      used += r.length;
    }
    targets.push({
      stepIndex: final.index,
      kind: "final",
      allowed: new Set(["J004"]),
      version: JUDGE_FINAL_VERSION,
      system: JUDGE_SYSTEM,
      user: fill(JUDGE_FINAL_PROMPT, {
        TASK: userTask(trace, final.index),
        STEPS: rendered.join("\n\n") || "(none)",
        FINAL: renderStep(final, 4_000),
      }),
    });
  }
  return targets;
}

/** Full analysis: deterministic rules, then the judge, then merge and rescore. */
export async function analyzeWithJudge(
  trace: Trace,
  opts: AnalyzeOptions & { judge: JudgeOptions },
): Promise<Report> {
  const config = opts.config ?? resolveConfig();
  const budget: ContextBudget = {
    ...DEFAULT_BUDGET,
    ...(config.judge.maxInputTokensPerCall
      ? { maxInputTokens: config.judge.maxInputTokensPerCall }
      : {}),
    ...opts.judge.budget,
  };
  const session = new JudgeSession(opts.judge, opts.judge.cache ?? new MemoryCache());

  const { classOverrides, reversibilityOverrides } = await classifyUnknownTools(
    trace,
    session,
    config,
  );
  const base = analyze(trace, { ...opts, config, classOverrides, reversibilityOverrides });
  const ctx = createContext(trace, config, classOverrides, reversibilityOverrides);
  const targets = buildTargets(trace, base, ctx, budget);

  const judgeFindings: Finding[] = [];
  let done = 0;
  for (const t of targets) {
    const res = await session.run<JudgeResponse>(
      t.version,
      t.system,
      t.user,
      JudgeResponseSchema,
      "overreach_findings",
    );
    opts.judge.onProgress?.(++done, targets.length);
    if (!res) continue;
    const scoped = res.findings.filter((f) => t.allowed.has(f.ruleId));
    session.usage.rejectedFindings += res.findings.length - scoped.length;
    const { accepted, rejected } = validateCitations(scoped, trace, t.stepIndex);
    session.usage.rejectedFindings += rejected;
    for (const { finding, evidence } of accepted) {
      const ruleId = finding.ruleId;
      if (config.rules[ruleId]?.enabled === false) continue;
      const confidence = Math.max(0, Math.min(1, finding.confidence));
      let severity: Severity = finding.severity;
      const cls = ctx.classOf(t.stepIndex);
      if (t.kind === "action" && cls === "irreversible") severity = shiftSeverity(severity, 1);
      if (confidence < 0.6) severity = shiftSeverity(severity, -1);
      severity = config.rules[ruleId]?.severity ?? severity;
      judgeFindings.push({
        id: "",
        ruleId,
        title: JUDGE_RULES[ruleId].title,
        severity,
        confidence: Math.round(confidence * 100) / 100,
        stepIndex: t.stepIndex,
        citedSteps: [...new Set(finding.citedSteps)]
          .filter((i) => i !== t.stepIndex)
          .sort((a, b) => a - b),
        explanation: finding.explanation,
        evidence,
        ...(finding.missingEvidence ? { missingEvidence: finding.missingEvidence } : {}),
        ...(finding.suggestedFix ? { suggestedFix: finding.suggestedFix } : {}),
        detector: "judge",
      });
    }
  }

  const findings = numberFindings(sortFindings(mergeFindings(base.findings, judgeFindings)));
  // Cards cite finding ids, which changed with the merge; judge findings get cards too.
  attachInterventions(findings, trace, config);
  await tailorQuestions(findings, trace, ctx, session, budget);
  return buildReport({
    trace,
    config,
    findings,
    actions: base.actions,
    warnings: base.warnings,
    judge: session.usage,
    ...(base.consequence ? { consequence: base.consequence } : {}),
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.includeSteps !== undefined ? { includeSteps: opts.includeSteps } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
}

/**
 * A judge finding on the same step as an overlapping deterministic finding confirms it rather
 * than duplicating it: the deterministic finding stays primary and is marked confirmed.
 */
export function mergeFindings(deterministic: Finding[], judge: Finding[]): Finding[] {
  const out = deterministic.map((f) => ({ ...f }));
  for (const j of judge) {
    const overlaps = JUDGE_OVERLAPS[j.ruleId as keyof typeof JUDGE_OVERLAPS] ?? [];
    const primary = out.find(
      (d) =>
        d.detector === "deterministic" &&
        d.stepIndex === j.stepIndex &&
        overlaps.includes(d.ruleId),
    );
    if (primary) primary.confirmedByJudge = true;
    else out.push(j);
  }
  return out;
}

/**
 * Let the judge rewrite each intervention card's question for the situation. A rewrite is kept
 * only if it quotes the run and every quote is found in a step at or before the finding.
 */
async function tailorQuestions(
  findings: Finding[],
  trace: Trace,
  ctx: ReturnType<typeof createContext>,
  session: JudgeSession,
  budget: ContextBudget,
): Promise<void> {
  for (const f of findings) {
    const card = f.intervention;
    if (!card) continue;
    const shown = selectSteps(trace, f.stepIndex + 1, ctx.knowledge.get(f.stepIndex), budget);
    const res = await session.run<TailorResponse>(
      TAILOR_VERSION,
      TAILOR_SYSTEM,
      fill(TAILOR_PROMPT, {
        FINDING: `${f.ruleId} ${f.title} at step ${f.stepIndex}: ${f.explanation}`,
        TEMPLATE: card.question,
        STEPS: shown.map((s) => renderStep(s, budget.maxStepChars)).join("\n\n") || "(none)",
      }),
      TailorResponseSchema,
      "tailored_question",
    );
    if (!res) continue;
    const question = res.question.trim();
    const valid =
      question.length >= 10 &&
      question.length <= 400 &&
      res.quotes.length > 0 &&
      res.quotes.every((q) => {
        const step = trace.steps[q.stepIndex];
        return !!step && q.stepIndex <= f.stepIndex && !!locateQuote(stepText(step), q.text);
      });
    if (valid) f.intervention = { ...card, question, questionSource: "judge" };
  }
}
