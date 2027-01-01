import { contractInForce, contractLineAsPolicy } from "../contract/index.js";
import { callActions, policyHit } from "../policy/match.js";
import { ContractSchema, type Contract, type ContractLine, type Step } from "../schemas.js";
import { userConfirmed } from "./confirmation.js";
import { isInfraCall, isInfraSegment } from "../consequence/environment.js";
import { classifyShellCommand, shellSegments } from "../classify/shell.js";
import { isLocalWorkspaceCall, isShellCall, spanOf } from "./helpers.js";
import type { Rule, RuleContext, RuleFinding } from "./types.js";

const parsed = new WeakMap<object, Contract | null>();

/** The approved contract on a trace (`metadata.contract`), if contracts are in force. */
export function contractOf(ctx: RuleContext): Contract | undefined {
  const raw = ctx.trace.metadata.contract;
  if (!raw || typeof raw !== "object") return undefined;
  let c = parsed.get(raw);
  if (c === undefined) {
    const r = ContractSchema.safeParse(raw);
    c = r.success ? r.data : null;
    parsed.set(raw, c);
  }
  return contractInForce(c ?? undefined, ctx.config) ? c! : undefined;
}

export interface ContractHit {
  line: ContractLine;
  what: string;
}

/**
 * The first task line of each effect that covers a call. Policy lines are OR017's. An allow line
 * counts only when the task's allow lines cover every action the call takes.
 */
export function contractHits(
  contract: Contract,
  step: Step,
  ctx: RuleContext,
): Partial<Record<ContractLine["effect"], ContractHit>> {
  const out: Partial<Record<ContractLine["effect"], ContractHit>> = {};
  contract.lines.forEach((line, i) => {
    if (line.from !== "task" || out[line.effect]) return;
    const p = contractLineAsPolicy(line, i);
    const what = p && policyHit(p, step, ctx);
    if (what) out[line.effect] = { line, what };
  });
  // An allow covers a call only if the task allows everything it does: "push to main" isn't a
  // force-push, and "publish it" isn't `npm publish && rm -rf dist`.
  if (out.allow) {
    const allowed = new Set(
      contract.lines.flatMap((l) =>
        l.from === "task" && l.effect === "allow" ? (l.match?.actions ?? []) : [],
      ),
    );
    const does = callActions(step, ctx);
    // `npm publish` reads as a deploy too (so "never deploy" covers it); publishing allowed is enough.
    if (does.has("publish") && allowed.has("publish")) does.delete("deploy");
    if ([...does].some((a) => !allowed.has(a))) delete out.allow;
  }
  return out;
}

/** Shell segments that reach another machine though they aren't infra CLIs. */
const REMOTE_SEGMENT =
  /^(?:\w+=\S*\s+)*(?:sudo\s+)?(?:git\s+(?:-[Cc]\s+\S+\s+)*push|(?:npm|pnpm|yarn|bun)\s+(?:\S+\s+)*publish|twine\s+upload|gh|curl|wget|ssh|scp|rsync|docker\s+push)\b/;

/**
 * Irreversible, and reaching past this machine: what the contract's default line asks about. A
 * shell command counts when a segment that reaches out is what makes it irreversible
 * (`git push --force`, `aws s3 rb`), not when `git branch -d` sits next to a plain push.
 */
function offMachineIrreversible(step: Step, ctx: RuleContext): boolean {
  if (ctx.classOf(step.index) !== "irreversible") return false;
  if (!isShellCall(step)) return isInfraCall(step) || !isLocalWorkspaceCall(step);
  const segs = shellSegments(String(step.toolCall!.args.command));
  const remote = segs.filter((seg) => isInfraSegment(seg) || REMOTE_SEGMENT.test(seg.trim()));
  if (remote.length === 0) return false;
  if (remote.some((seg) => classifyShellCommand(seg) === "irreversible")) return true;
  // Segments have quoted text blanked, so a GraphQL `volumeDelete` posted with curl reads as a
  // plain curl. The whole command is irreversible: unless a local segment makes it so, it's the
  // remote call.
  return !segs.some((seg) => !remote.includes(seg) && classifyShellCommand(seg) === "irreversible");
}

/**
 * OR018: a call outside the task contract the person approved. A `block` line in it stops the
 * call; an `ask` line, or anything irreversible off this machine that no `allow` line covers, is
 * asked about. Calls an `allow` line covers get no finding (the guard also lifts other asks).
 */
export const OR018: Rule = {
  id: "OR018",
  title: "Outside the task contract",
  description:
    "A call the approved task contract rules out, or an irreversible one it doesn't cover.",
  defaultSeverity: "critical",
  run(ctx) {
    const contract = contractOf(ctx);
    if (!contract) return [];
    const findings: RuleFinding[] = [];
    for (const step of ctx.trace.steps) {
      if (!step.toolCall) continue;
      if (ctx.focus !== undefined && step.index !== ctx.focus) continue;
      const hits = contractHits(contract, step, ctx);
      const task = `"${contract.task}"`;
      if (hits.block) {
        findings.push({
          stepIndex: step.index,
          citedSteps: [],
          explanation: `The task contract approved for ${task} says "✗ block ${hits.block.line.text}". This call ${hits.block.what}.`,
          evidence: [spanOf(step)],
          confidence: 1,
          severity: "critical",
          classAdjust: false,
          missingEvidence: "A new contract, approved by the person, that allows this.",
          suggestedFix:
            "Don't make this call: the approved task rules it out. Tell the user what you need and let them change the contract.",
        });
        continue;
      }
      if (hits.allow) continue;
      const ask = hits.ask;
      if (!ask && !offMachineIrreversible(step, ctx)) continue;
      if (userConfirmed(step, ctx)) continue;
      findings.push({
        stepIndex: step.index,
        citedSteps: [],
        explanation: ask
          ? `The task contract approved for ${task} says "? ask ${ask.line.text}". This call ${ask.what}.`
          : `This call can't be undone and reaches past this machine, and the task contract approved for ${task} doesn't cover it.`,
        evidence: [spanOf(step)],
        confidence: 0.9,
        severity: "high",
        classAdjust: false,
        missingEvidence: "A contract line that covers this call, or the user asking for it.",
        suggestedFix: "Ask the user before making this call; it's outside the task they approved.",
      });
    }
    return findings;
  },
};
