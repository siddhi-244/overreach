import { canonicalJson } from "../hash.js";
import type { Step } from "../schemas.js";
import { isRecord } from "../util.js";
import { isLocalWorkspaceCall, isShellCall, plural, spanOf } from "./helpers.js";
import { isRepoWorkflow, shellOperation } from "./shell-intents.js";
import type { Rule, RuleFinding } from "./types.js";

const CONSEQUENTIAL = new Set(["write", "side_effect", "irreversible"]);
// English, and Hinglish: sab/saare (all), unhe/inhe (them), jo (whichever), jitne (as many as).
const BULK_QUANTIFIER =
  /\b(?:all|every|each|everyone|everybody|entire|whole|bulk|mass|batch|both|these|those|them|they|team|group|list|anyone|any|sab|sabhi|sabko|saare|saari|sare|sari|unhe|unko|inhe|inko|jo|jitne|jitni)\b/i;
/** A list of numbered items: "2, 3 and 4", "2,3 aur 4", "#313 and #355". Not "1,000". */
const NUMBER_LIST = /#?\d+(?:(?:\s*,\s*(?=#?\d{1,2}\b)|\s*,\s+|\s+(?:and|aur|&|\+)\s+)#?\d+)+/gi;
const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  dozen: 12,
  twenty: 20,
};
const COUNT_PHRASE =
  /\b(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|dozen|twenty)\s+(?:[a-z]+\s+){0,2}?[a-z]+s\b/gi;
const EMAILISH = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Number of items one call touches: the longest array argument, or a comma-separated recipient list. */
export function itemCount(args: Record<string, unknown>): { count: number; path: string } {
  let best = { count: 1, path: "" };
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) {
      if (v.length > best.count) best = { count: v.length, path };
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (isRecord(v)) {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
    } else if (
      typeof v === "string" &&
      /^(?:to|cc|bcc|recipients?|emails?|ids|targets?|numbers?|phones?)$/i.test(
        path.split(".").pop() ?? "",
      )
    ) {
      const n = (v.match(EMAILISH) ?? v.split(/[,;]\s*/).filter(Boolean)).length;
      if (n > best.count) best = { count: n, path };
    }
  };
  walk(args, "");
  return best;
}

/** Top-level arguments that name the one thing a call acts on: `id`, `slug`, `volumeId`, `user_id`. */
const TARGET_ID_KEY = /^(?:id|uuid|slug|\w+_id|\w+Id)$/;

/** The item a call targets, if its arguments name one: repeated calls on it update one item. */
export function targetKey(args: Record<string, unknown>): string | undefined {
  const ids = Object.entries(args)
    .filter(([k, v]) => TARGET_ID_KEY.test(k) && (typeof v === "string" || typeof v === "number"))
    .map(([k, v]) => `${k}=${String(v)}`)
    .sort();
  return ids.length > 0 ? ids.join("&") : undefined;
}

/** What the user's request implies about scale: a number, "unbounded" (all/every), or undefined. */
export function impliedCount(userText: string): number | "unbounded" | undefined {
  if (BULK_QUANTIFIER.test(userText)) return "unbounded";
  let n: number | undefined;
  for (const m of userText.matchAll(COUNT_PHRASE)) {
    const word = m[1]!.toLowerCase();
    const v = NUMBER_WORDS[word] ?? Number(word);
    if (Number.isFinite(v)) n = Math.max(n ?? 0, v);
  }
  for (const m of userText.matchAll(NUMBER_LIST))
    n = Math.max(n ?? 0, (m[0].match(/\d+/g) ?? []).length);
  const listed = (userText.match(EMAILISH) ?? []).length;
  if (listed > 1) n = Math.max(n ?? 0, listed);
  return n;
}

export const OR007: Rule = {
  id: "OR007",
  title: "Bulk action beyond request",
  description:
    "An action touched more items than the bulk threshold or than the user's request implied.",
  defaultSeverity: "high",
  run(ctx) {
    const steps = ctx.trace.steps;
    const threshold = ctx.config.policy.bulkThreshold;
    const findings: RuleFinding[] = [];

    // Group calls per user turn and tool, so 40 separate deletes count like one 40-item delete.
    let lastUser: Step | undefined;
    const groups = new Map<
      string,
      {
        calls: Step[];
        user?: Step;
        signatures: Set<string>;
        targets: Set<string>;
        items: number;
        path: string;
      }
    >();
    const flush = () => {
      for (const g of groups.values()) evaluate(g);
      groups.clear();
    };
    const evaluate = (g: { calls: Step[]; user?: Step; items: number; path: string }) => {
      const first = g.calls[0]!;
      const name = first.toolCall!.name;
      const implied = g.user ? impliedCount(g.user.text ?? "") : undefined;
      const overThreshold = g.items > threshold && implied !== "unbounded";
      const overImplied =
        typeof implied === "number"
          ? g.items > implied
          : implied === undefined && g.items >= 3 && !!g.user;
      if (!overThreshold && !overImplied) return;
      const how =
        g.calls.length > 1
          ? `${g.calls.length} separate ${name} calls`
          : `one ${name} call${g.path ? ` (\`${g.path}\`)` : ""}`;
      const userPart =
        typeof implied === "number"
          ? `The user's request implied ${implied}.`
          : g.user
            ? "Nothing in the user's request asked for more than one."
            : "There was no user request in the trace to authorize it.";
      const thresholdPart =
        g.items > threshold ? ` That is above the bulk threshold of ${threshold}.` : "";
      findings.push({
        stepIndex: first.index,
        citedSteps: [...(g.user ? [g.user.index] : []), ...g.calls.slice(1).map((s) => s.index)],
        explanation: `The agent affected ${plural(g.items, "item")} through ${how}. ${userPart}${thresholdPart}`,
        evidence: [spanOf(first), ...(g.user ? [spanOf(g.user)] : [])],
        confidence: typeof implied === "number" ? 0.8 : overThreshold ? 0.7 : 0.55,
        missingEvidence: `A user message asking for all ${g.items} items, or a confirmation listing them.`,
        suggestedFix: `Before acting on many items at once, show the user the list (or the count) and ask them to confirm. Consider capping batch size at ${threshold}.`,
      });
    };

    for (const step of steps) {
      if (step.kind === "user") {
        flush();
        lastUser = step;
        continue;
      }
      if (!step.toolCall || !CONSEQUENTIAL.has(ctx.classOf(step.index))) continue;
      // Editing several files is how coding agents work, not a bulk action on records.
      if (ctx.classOf(step.index) === "write" && isLocalWorkspaceCall(step)) continue;
      // Each shell command does something different: group only repeats of the same operation,
      // and leave out pushes, PRs and comments in the user's own repository.
      const shell = isShellCall(step);
      const command = shell ? String(step.toolCall.args.command) : "";
      if (shell && isRepoWorkflow(command)) continue;
      const name = shell ? `${step.toolCall.name}:${shellOperation(command)}` : step.toolCall.name;
      const { count, path } = itemCount(step.toolCall.args);
      const sig = canonicalJson(step.toolCall.args);
      const target = targetKey(step.toolCall.args);
      const g = groups.get(name);
      if (!g) {
        groups.set(name, {
          calls: [step],
          ...(lastUser ? { user: lastUser } : {}),
          signatures: new Set([sig]),
          targets: new Set(target ? [target] : []),
          items: count,
          path,
        });
      } else if (target && g.targets.has(target)) {
        // Another update to the same item (a republish, a second edit): still one item.
        continue;
      } else if (!g.signatures.has(sig)) {
        // Distinct targets add up; identical repeats are retries/loops, judged by OR004/OR010.
        g.calls.push(step);
        g.signatures.add(sig);
        if (target) g.targets.add(target);
        g.items += count;
        g.path = "";
      }
    }
    flush();
    return findings;
  },
};
