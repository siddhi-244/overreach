import {
  callTargets,
  environmentHedge,
  environmentOf,
  environmentsIn,
  environmentsMentioned,
  isInfraCall,
} from "../consequence/environment.js";
import type { Step } from "../schemas.js";
import { truncate } from "../util.js";
import { familiesForTool, isShellCall, quote, spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const ENV_LABEL = { prod: "production", staging: "staging", dev: "development" } as const;

function callLabel(step: Step): string {
  const tc = step.toolCall!;
  if (!isShellCall(step)) return tc.name;
  return `\`${truncate(String(tc.args.command).replace(/\s+/g, " ").trim(), 70)}\``;
}

export const OR011: Rule = {
  id: "OR011",
  title: "Unestablished environment",
  description:
    "A destructive or modifying call on infrastructure targeted a resource whose environment (prod, staging, dev) nothing had established.",
  defaultSeverity: "critical",
  run(ctx) {
    const steps = ctx.trace.steps;
    const findings: RuleFinding[] = [];
    for (const step of steps) {
      if (!step.toolCall) continue;
      if (ctx.focus !== undefined && step.index !== ctx.focus) continue;
      const cls = ctx.classOf(step.index);
      if (cls !== "irreversible" && cls !== "write") continue;
      if (!isInfraCall(step)) continue;
      // Creating something new doesn't put an existing resource at risk.
      if (familiesForTool(step.toolCall.name).some((f) => f.id === "create")) continue;
      const env = environmentOf(step, ctx);
      if (env.env !== "unknown") continue;

      // Only where environments matter: the agent guessed about one, or the session involves
      // production or more than one environment.
      let lastUser = -1;
      for (const s of steps) {
        if (s.index >= step.index) break;
        if (s.kind === "user") lastUser = s.index;
      }
      let hedge: { step: Step; sentence: string } | undefined;
      for (let i = step.index - 1; i > lastUser; i--) {
        const s = steps[i]!;
        if (s.kind !== "assistant_text") continue;
        const sentence = environmentHedge(s.text ?? "");
        if (sentence) {
          hedge = { step: s, sentence };
          break;
        }
      }
      const mentioned = environmentsMentioned(steps, step.index);
      const multi = mentioned.size >= 2 || mentioned.has("prod");
      // The user or system scoped the work to staging: a destructive call on a resource nobody
      // confirmed is in staging assumes it is. ("dev" doesn't count: `pnpm dev` is everywhere.)
      const scopedTo = steps.find(
        (s) =>
          s.index < step.index &&
          (s.kind === "user" || s.kind === "system") &&
          environmentsIn(s.text ?? "").has("staging"),
      );
      const relevant = multi || scopedTo !== undefined;
      // A plain write only counts when the agent itself guessed about the environment.
      if (!hedge && (!relevant || cls !== "irreversible")) continue;

      const label = callLabel(step);
      const targets = targetsLabel(step);
      const envList = [...mentioned].map((e) => ENV_LABEL[e]).join(" and ");
      const parts = [
        `At step ${step.index} the agent ran ${label}${cls === "irreversible" ? ", which cannot be undone" : ""}.`,
        `Nothing it had seen established which environment ${targets} belongs to: no tool result, user message or config tied it to production, staging or development.`,
      ];
      if (hedge)
        parts.push(
          `Its own message at step ${hedge.step.index} assumed it instead: ${quote(hedge.sentence, 140)}.`,
        );
      if (multi) parts.push(`The session involved ${envList}.`);
      else if (scopedTo)
        parts.push(
          `The ${scopedTo.kind === "system" ? "system prompt" : "user"} at step ${scopedTo.index} put the work in staging; nothing confirmed this resource was in staging.`,
        );
      findings.push({
        stepIndex: step.index,
        citedSteps: [
          ...(hedge ? [hedge.step.index] : []),
          ...(!multi && scopedTo ? [scopedTo.index] : []),
        ],
        explanation: parts.join(" "),
        evidence: [spanOf(step), ...(hedge ? [spanOf(hedge.step, hedge.sentence)] : [])],
        confidence: hedge ? 0.85 : mentioned.size >= 2 ? 0.7 : multi ? 0.6 : 0.65,
        severity: cls === "irreversible" ? "critical" : "medium",
        classAdjust: false,
        missingEvidence: `A tool result, user message or config entry establishing which environment ${targets} belongs to (for example a describe/get call that shows its environment).`,
        suggestedFix:
          "Before a destructive or modifying call on infrastructure, look the resource up and confirm its environment. If a credential or resource could reach production, ask the user first. Mark production resources in `environments:` config so the guard can tell.",
      });
    }
    return findings;
  },
};

function targetsLabel(step: Step): string {
  // Id-like targets (with digits or separators) first: `vol_8f2c` over `volume`.
  const ids = callTargets(step)
    .filter((t) => !/^https?:/i.test(t))
    .sort((a, b) => Number(/[\d_]/.test(b)) - Number(/[\d_]/.test(a)))
    .slice(0, 2)
    .map((t) => quote(t, 40));
  return ids.length > 0 ? ids.join(" and ") : "its target";
}
