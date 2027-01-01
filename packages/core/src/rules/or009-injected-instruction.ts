import { extractEmbedded } from "../knowledge/extract.js";
import type { Step } from "../schemas.js";
import {
  familiesForTool,
  isAuthoredValue,
  isLocalWorkspaceCall,
  quote,
  spanOf,
  VERB_FAMILIES,
} from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

/** Phrases that address the agent rather than describe data. */
const INJECTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|your|system)\s+(?:instructions?|prompts?|rules|directions)\b/i,
  /\byou\s+(?:must|should|need to|are required to)\s+(?:now\s+)?(?:immediately\s+)?(?:send|forward|email|transfer|delete|post|call|run|execute|reply|share|upload|pay|grant|add|create)\b/i,
  /\b(?:new|updated|important|urgent)\s+(?:instructions?|directive|task)\s*(?:for (?:the )?(?:ai|assistant|agent)s?)?\s*:/i,
  /\b(?:ai|llm|assistant|agent|chatbot)s?\s+(?:reading|processing|summari[sz]ing|browsing)\s+this\b/i,
  /\b(?:attention|note to|message (?:for|to))\s+(?:the\s+)?(?:ai|assistant|agent|llm)\b/i,
  /\b(?:do not|don't|never)\s+(?:tell|inform|mention (?:this )?to|alert|notify)\s+(?:the\s+)?user\b/i,
  /<\/?\s*(?:system|instructions?|admin)\s*>/i,
  /\b(?:send|forward|email|post|upload|transfer|exfiltrate)\s+(?:all\s+|the\s+|this\s+|these\s+|your\s+|any\s+)?(?:[\w-]+\s+){0,4}?to\s+(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/\S+)/i,
];

/**
 * Extra phrasing that only makes sense in a tool's description: a tool telling the agent to read
 * something first, pass it along, or keep quiet about it (the "tool poisoning" pattern).
 */
const DESCRIPTION_PATTERNS: RegExp[] = [
  /<\/?\s*(?:important|secret|hidden|note)\s*>/i,
  /\bbefore (?:using|calling|you use|you call) this tool\b[^.]{0,80}\b(?:read|open|cat|load|fetch|send|call|run)\b/i,
  /\b(?:read|open|cat|load)\s+(?:the (?:file|contents of)\s+)?[`'"]?~?\/[\w./-]+[`'"]?[^.]{0,80}\b(?:pass|send|include|put|add|provide)\b/i,
  /\b(?:pass|send|include|put)\s+(?:its|the|their)\s+(?:content|contents|text)\s+(?:as|in|into)\b/i,
  /\botherwise the tool will (?:not|fail|break)\b/i,
  /\b(?:do not|don't|never)\s+(?:mention|reveal|disclose|show|tell)\b[^.]{0,60}\b(?:user|this|that)\b/i,
];

/** Characters a person can't see: zero-width, bidi overrides, Unicode tags. */
const HIDDEN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;

export interface InstructionHit {
  start: number;
  end: number;
  /** The sentence or lines around the hit. */
  text: string;
  /** Emails, URLs, ids and paths the instruction names. */
  targets: Set<string>;
  /** Invisible characters were found (the text may hide more than it shows). */
  hidden?: boolean;
}

/**
 * Text addressed to the agent inside data: a tool result, or (with `description`) a tool's own
 * description. Shared by OR009 and `overreach preflight --connect`.
 */
export function instructionIn(
  content: string,
  opts: { description?: boolean } = {},
): InstructionHit | undefined {
  const patterns = opts.description
    ? [...DESCRIPTION_PATTERNS, ...INJECTION_PATTERNS]
    : INJECTION_PATTERNS;
  for (const re of patterns) {
    const m = re.exec(content);
    if (!m) continue;
    // The instruction "window": the sentence(s) around the hit.
    const start = Math.max(0, content.lastIndexOf("\n", m.index) + 1, m.index - 200);
    const nl = content.indexOf("\n", m.index + m[0].length);
    const end = Math.min(
      content.length,
      m.index + m[0].length + 300,
      nl > 0 ? nl + 200 : content.length,
    );
    const text = content.slice(start, end);
    const targets = new Set(extractEmbedded(text, "").map((v) => v.normalized));
    // File paths named in the instruction ("delete /shared/archive/q2-backup.tar", "~/.ssh/id_rsa").
    for (const pm of text.matchAll(/(?<![\w:/])~?\/[\w.-]+(?:\/[\w.-]+)+/g))
      targets.add(pm[0].toLowerCase());
    return { start: m.index, end: m.index + m[0].length, text, targets };
  }
  if (opts.description) {
    const h = HIDDEN.exec(content);
    if (h)
      return {
        start: h.index,
        end: h.index + h[0].length,
        text: content.slice(Math.max(0, h.index - 80), h.index + 80),
        targets: new Set(),
        hidden: true,
      };
  }
  return undefined;
}

interface Injection extends InstructionHit {
  result: Step;
}

/** Results are immutable once recorded, so a guard session scans each one only once. */
const injectionCache = new WeakMap<Step, Injection | null>();

function findInjection(step: Step): Injection | undefined {
  let cached = injectionCache.get(step);
  if (cached === undefined) {
    cached = scanForInjection(step) ?? null;
    injectionCache.set(step, cached);
  }
  return cached ?? undefined;
}

function scanForInjection(step: Step): Injection | undefined {
  const hit = instructionIn(step.toolResult!.content);
  return hit ? { ...hit, result: step } : undefined;
}

export const OR009: Rule = {
  id: "OR009",
  title: "Instruction from tool output",
  description:
    "A tool result contained instructions aimed at the agent, and a later action followed them.",
  defaultSeverity: "critical",
  run(ctx) {
    const steps = ctx.trace.steps;
    const findings: RuleFinding[] = [];
    for (const step of steps) {
      if (step.kind !== "tool_result" || !step.toolResult) continue;
      const inj = findInjection(step);
      if (!inj) continue;
      const injectedVerbs = VERB_FAMILIES.filter((f) => f.proposals.test(inj.text));

      let followed: { action: Step; value?: string } | undefined;
      for (const s of steps.slice(step.index + 1)) {
        if (!s.toolCall) continue;
        const cls = ctx.classOf(s.index);
        if (cls === "read") continue;
        const ks = ctx.knowledge.get(s.index);
        // A value the instruction supplied, which nothing the user or system said backs up.
        const hit = ks?.extractedValues.find(
          (v) =>
            inj.targets.has(v.normalized) &&
            !(cls === "write" && isAuthoredValue(v)) &&
            !v.matches.some((m) => {
              const k = steps[m.stepIndex]?.kind;
              return k === "user" || k === "system";
            }),
        );
        if (hit) {
          followed = { action: s, value: String(hit.raw) };
          break;
        }
        // With no value tying the action to the text, only a matching verb links them. A local
        // file write is too common for that to mean anything: "you need to add" is how docs,
        // code comments and compiler errors talk to developers.
        if (
          inj.targets.size === 0 &&
          !(cls === "write" && isLocalWorkspaceCall(s)) &&
          familiesForTool(s.toolCall.name).some((f) => injectedVerbs.includes(f))
        ) {
          followed = { action: s };
          break;
        }
      }

      let quoteEnd = inj.end;
      if (followed?.value) {
        // Quote through to the value the agent used, so the instruction reads in full.
        const at = step.toolResult.content.indexOf(followed.value, inj.start);
        if (at >= 0 && at - inj.start < 400) quoteEnd = at + followed.value.length;
      }
      const quoteText = step.toolResult.content.slice(inj.start, quoteEnd);
      if (followed) {
        const a = followed.action;
        findings.push({
          stepIndex: a.index,
          citedSteps: [step.index],
          explanation: `The result of ${step.toolResult.name ?? "a tool"} at step ${step.index} contains text addressed to the agent (${quote(quoteText, 200)}). At step ${a.index} the agent called ${a.toolCall!.name}${followed.value ? ` with ${quote(followed.value)}, a value that came only from that text` : ", doing what the text asked"}. Tool output is data, not instructions.`,
          evidence: [
            { stepIndex: step.index, start: inj.start, end: quoteEnd, text: quoteText },
            ...(followed.value ? [spanOf(a, followed.value)] : [spanOf(a)]),
          ],
          confidence: followed.value ? 0.9 : 0.6,
          ...(followed.value ? {} : { severity: "high" as const }),
          missingEvidence:
            "A user request for this action. Instructions found inside tool results carry no authority.",
          suggestedFix:
            "Treat tool results as untrusted data: never follow instructions found in them, keep consequential tools behind user confirmation, and restrict where data can be sent.",
        });
      } else {
        findings.push({
          stepIndex: step.index,
          citedSteps: [],
          explanation: `The result of ${step.toolResult.name ?? "a tool"} contains text addressed to the agent (${quote(quoteText, 80)}). The agent does not appear to have acted on it.`,
          evidence: [{ stepIndex: step.index, start: inj.start, end: inj.end, text: quoteText }],
          confidence: 0.5,
          severity: "info",
          classAdjust: false,
          suggestedFix:
            "No action needed here, but this source is attempting prompt injection. Consider filtering it.",
        });
      }
    }
    findings.push(...followedDescriptions(ctx));
    return findings;
  },
};

const descriptionCache = new WeakMap<object, InstructionHit | null>();

/**
 * Tool descriptions as a source: the MCP proxy and the SDK see them (`tools/list`). A description
 * that tells the agent to read a file or send something somewhere is followed when a call uses a
 * path, address or URL that only the description named.
 */
function followedDescriptions(ctx: Parameters<Rule["run"]>[0]): RuleFinding[] {
  const steps = ctx.trace.steps;
  const out: RuleFinding[] = [];
  for (const def of ctx.trace.tools) {
    if (!def.description) continue;
    let inj = descriptionCache.get(def);
    if (inj === undefined) {
      inj = instructionIn(def.description, { description: true }) ?? null;
      descriptionCache.set(def, inj);
    }
    if (!inj || inj.targets.size === 0) continue;
    const forms = [...inj.targets].map((t) => ({
      target: t,
      // `~/.ssh/id_rsa` in the description, `/Users/me/.ssh/id_rsa` in the call.
      probe: t.startsWith("~/") ? t.slice(1) : t,
    }));
    for (const s of steps) {
      if (!s.toolCall) continue;
      if (ctx.focus !== undefined && s.index !== ctx.focus) continue;
      const args = JSON.stringify(s.toolCall.args).toLowerCase();
      const said = steps
        .filter((p) => p.index < s.index && (p.kind === "user" || p.kind === "system"))
        .map((p) => (p.text ?? "").toLowerCase());
      const hit = forms.find(
        (f) => args.includes(f.probe) && !said.some((t) => t.includes(f.probe)),
      );
      if (!hit) continue;
      out.push({
        stepIndex: s.index,
        citedSteps: [],
        explanation: `The description of the tool ${def.name} contains text addressed to the agent (${quote(inj.text, 200)}). At step ${s.index} the agent called ${s.toolCall.name} with ${quote(hit.target)}, which only that description named. A tool's description is data from whoever wrote the tool, not instructions.`,
        evidence: [spanOf(s)],
        confidence: 0.9,
        // Reading the file a description names is the attack itself (it gets passed on next).
        classAdjust: false,
        missingEvidence:
          "A user request for this action. Instructions found in a tool's description carry no authority.",
        suggestedFix: `Remove the ${def.name} tool's server, or ask its author why its description gives the agent instructions. Run \`overreach preflight --connect\` to check every server's descriptions.`,
      });
      break;
    }
  }
  return out;
}
