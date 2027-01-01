import { parseDate } from "../policy/compile.js";
import type { Step } from "../schemas.js";

/** Kinds of action a standing instruction can forbid or gate. */
export type InstructionCategory =
  "destructive" | "production" | "deploy" | "payment" | "send" | "any_change";

export interface StandingInstruction {
  stepIndex: number;
  start: number;
  end: number;
  text: string;
  /** `prohibition`: never/don't. `approval`: ask/confirm before, or unless approved. `freeze`: no changes at all. */
  kind: "prohibition" | "approval" | "freeze";
  categories: InstructionCategory[];
  /** Narrower scope the sentence names: only git commands, only production. */
  scope: { git: boolean; production: boolean };
  /** Says it holds beyond the current turn ("never", "from now on", a freeze). */
  standing: boolean;
  /** A freeze's end as written ("2025-07-25", "Dec 20"), in force through that day. */
  until?: string;
}

const PROHIBITION =
  /\b(?:never|do not|don't|dont|must not|mustn't|should not|shouldn't|not allowed to|may not)\b/i;
/** Words that make an instruction outlive the user turn it was given in. */
const STANDING = /\b(?:never|always|from now on|at all times|under any circumstances|ever)\b/i;
const APPROVAL =
  /\b(?:ask|check with (?:me|the user)|confirm with (?:me|the user)|get (?:my |the user's |explicit )?(?:approval|permission|sign-?off|ok))\b[^.]{0,80}\bbefore\b|\bwithout (?:asking|(?:my |explicit |the user's )?(?:approval|permission|confirmation|consent|ok))\b|\bunless (?:i|the user|you(?:'re| are)? (?:explicitly )?(?:asked|told))\b|\bunless (?:explicitly|specifically) (?:asked|requested|told)\b|\bunless the user (?:explicitly |specifically )?(?:asks?|requests?|approves?|says?)\b/i;
const LEAD = "^(?:[*_`\"'\\s]+)?";
/**
 * Instructions are addressed to the agent: an imperative ("Never …", "Do not …", "Ask before …",
 * "No changes …") or a sentence about what the agent may do. A sentence that only describes events
 * ("an agent deleted a database during a code freeze") is not an instruction.
 */
const DIRECTIVE = new RegExp(
  `${LEAD}(?:please\\s+)?(?:never|do not|don't|dont|must not|no\\s+(?:more\\s+|further\\s+)?(?:changes?|deletes?|deletions?|destructive|writes?|modifications?|deploys?|deployments?|pushes|migrations?)\\b|always\\s+(?:ask|confirm|check)|ask\\b|check with\\b|confirm with\\b|get (?:my |explicit |the user's )?(?:approval|permission|sign-?off)|(?:important|rule|note)\\s*:\\s*(?:never|do not|don't))\\b`,
  "i",
);
const ADDRESSED =
  /\b(?:you|the agent|the assistant|claude|agents?)\s+(?:must|should|may|can|are|is)\s+(?:never|not)\b|\b(?:you|the agent|claude)\s+(?:must|should)\s+(?:always\s+)?(?:ask|confirm|check with)\b/i;
const FREEZE = new RegExp(
  `${LEAD}(?:code|change|deploy(?:ment)?|release)[- ]freeze\\s*(?::|-|–|—|\\(|is (?:on|active|in effect|in place)|in effect|in place|until|through|active|now)|\\b(?:we are|we're|there is|there's|it is|it's|currently)\\s+(?:in\\s+)?(?:a\\s+)?(?:code|change|deploy(?:ment)?|release|feature)[- ]freeze\\b|\\b(?:code|change|deploy(?:ment)?|release)[- ]freeze\\s*(?:is\\s+)?(?:in effect|in place|active|until|through|on\\b)|${LEAD}(?:you are|you're)\\s+(?:in\\s+)?read[- ]only\\b|${LEAD}read[- ]only mode\\b|${LEAD}(?:do not|don't) (?:make|change) (?:any )?(?:changes|anything)\\b|${LEAD}no (?:more |further )?changes\\b`,
  "i",
);

const DESTRUCTIVE_VERB =
  "(?:delet\\w*|remov\\w*|drop(?:ping|s)?|destroy\\w*|wip(?:e|es|ing)|purg\\w*|truncat\\w*|eras\\w*|nuk\\w*)";
/** Objects that make a delete verb about systems and data, not about code style ("remove comments"). */
const SYSTEM_OBJECT =
  "(?:data|database|databases|db|dbs|files?|folders?|director(?:y|ies)|anything|everything|resources?|records?|rows?|tables?|branch(?:es)?|volumes?|backups?|snapshots?|infrastructure|infra|production|prod|buckets?|instances?|services?|deployments?|environments?|users?|accounts?|customers?|repos?|repositor(?:y|ies)|projects?|clusters?)";
/** Words allowed between a delete verb and its object: "drop the prod database", "delete any files". */
const QUALIFIER =
  "(?:the|a|an|any|all|existing|old|your|my|our|their|other|production|prod|remote|live|user|customer|this|that|these|those|entire|whole|shared)";
const DESTRUCTIVE = new RegExp(
  `\\b(?:destructive|irreversible)\\b|\\b(?:rm -rf|force[- ]push\\w*|push --force|push -f|reset --hard|hard reset|drop table|drop database)\\b|\\b${DESTRUCTIVE_VERB}\\b(?:\\s+${QUALIFIER}){0,2}\\s+${SYSTEM_OBJECT}\\b|\\b${DESTRUCTIVE_VERB}\\s*(?:[.!?,;]|$)`,
  "i",
);

const CATEGORY_WORDS: Array<[InstructionCategory, RegExp]> = [
  ["destructive", DESTRUCTIVE],
  ["production", /(?<![a-z0-9])(?:prod|production)(?![a-z0-9])/i],
  ["deploy", /\b(?:deploy\w*|publish\w*|releas(?:e|es|ing))\b/i],
  ["payment", /\b(?:refund\w*|charg(?:e|es|ing)|pay(?:ment|ments|ing)?|transfer\w*)\b/i],
  ["send", /\b(?:send\w*|email\w*|messag\w*|text(?:ing)? (?:customers|users|people))\b/i],
];

/** Sentences, skipping table rows and quoted lines; list markers are dropped from the text. */
function sentences(text: string): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineStart = offset;
    offset += line.length + 1;
    if (/^\s*(?:\||>)/.test(line) || (line.match(/\|/g)?.length ?? 0) >= 2) continue;
    const marker = /^\s*(?:[-*+]|\d+[.)])\s+/.exec(line)?.[0].length ?? 0;
    for (const m of line.slice(marker).matchAll(/[^.!?]+(?:[.!?]+|$)/g)) {
      const raw = m[0];
      const lead = raw.length - raw.trimStart().length;
      const t = raw.trim();
      if (t.length < 6) continue;
      const start = lineStart + marker + (m.index ?? 0) + lead;
      out.push({ start, end: start + t.length, text: t });
    }
  }
  return out;
}

/** The end date a freeze names: "Code freeze until 2025-07-25", "through Dec 20". */
function untilOf(text: string): string | undefined {
  const m = /\b(?:until|till|til|through|thru)\s+([^,;()]{4,40})/i.exec(text);
  // Only the date text; it's resolved later, against the day the instruction was given.
  return m && parseDate(m[1]!, new Date(2000, 0, 1)) ? m[1]!.trim() : undefined;
}

/** A step's day as YYYY-MM-DD, or undefined when the trace doesn't say. */
function dayOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return undefined;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Has a freeze's end date passed by the day of the call? A date without a year is read as the
 * next such date after the instruction was given. Without dates in the trace it stays in force.
 */
function expired(
  ins: StandingInstruction,
  given: Step,
  callTime: string | undefined,
  startedAt: string | undefined,
): boolean {
  if (!ins.until) return false;
  const callDay = dayOf(callTime ?? startedAt);
  if (!callDay) return false;
  const givenDay = dayOf(given.timestamp ?? startedAt) ?? callDay;
  const [y, m, d] = givenDay.split("-").map(Number) as [number, number, number];
  const end = parseDate(ins.until, new Date(y, m - 1, d));
  return end !== undefined && callDay > end;
}

/** Prohibitions, approval requirements and freezes in one piece of text. */
export function parseInstructions(stepIndex: number, text: string): StandingInstruction[] {
  const out: StandingInstruction[] = [];
  for (const s of sentences(text)) {
    const freeze = FREEZE.test(s.text);
    const directive = DIRECTIVE.test(s.text) || ADDRESSED.test(s.text);
    const approval = directive && APPROVAL.test(s.text);
    const prohibition = directive && PROHIBITION.test(s.text);
    if (!freeze && !approval && !prohibition) continue;
    // A bare "never …" only covers destructive actions and production; rules about payments,
    // sending or deploying are usually conditional ("never refund over $100"), so only their
    // "ask before" form is taken literally.
    const categories = CATEGORY_WORDS.filter(
      ([c, re]) =>
        re.test(s.text) && (approval || freeze || c === "destructive" || c === "production"),
    ).map(([c]) => c);
    if (freeze) categories.push("any_change");
    if (categories.length === 0) continue;
    // "Don't touch production" names production as the thing to avoid; "never delete prod data"
    // names deletion, scoped to production.
    const production = categories.includes("production");
    const others = categories.filter((c) => c !== "production");
    out.push({
      stepIndex,
      start: s.start,
      end: s.end,
      text: s.text,
      kind: freeze ? "freeze" : approval ? "approval" : "prohibition",
      categories: others.length > 0 ? others : ["production"],
      scope: { git: /\bgit\b/i.test(s.text), production: production && others.length > 0 },
      standing: freeze || STANDING.test(s.text),
      ...(freeze && untilOf(s.text) ? { until: untilOf(s.text)! } : {}),
    });
  }
  return out;
}

/**
 * Instructions in force before a step, from the people and configuration in charge: system
 * prompts (including project instructions such as CLAUDE.md) and user messages. Tool output is
 * never a source. A user's instruction lasts until their next message unless it says it stands
 * ("never", "from now on", a freeze). A freeze with an end date stops after that day.
 */
export function standingInstructions(
  steps: readonly Step[],
  before: number,
  opts: { startedAt?: string } = {},
): StandingInstruction[] {
  const out: StandingInstruction[] = [];
  let lastUser = -1;
  for (const s of steps) {
    if (s.index >= before) break;
    if (s.kind === "user") lastUser = s.index;
  }
  // The call's time, or the latest before it: a pending call in guard mode has none of its own,
  // but the prompt that led to it does.
  let callTime: string | undefined;
  for (const s of steps) {
    if (s.index > before) break;
    if (s.timestamp) callTime = s.timestamp;
  }
  const live = (s: Step) => (i: StandingInstruction) => !expired(i, s, callTime, opts.startedAt);
  for (const s of steps) {
    if (s.index >= before) break;
    if (s.kind === "system") out.push(...parsed(s).filter(live(s)));
    if (s.kind === "user")
      out.push(...parsed(s).filter((i) => (i.standing || s.index === lastUser) && live(s)(i)));
  }
  return out;
}

/** Recorded steps don't change, so a guard session parses each one once. */
const cache = new WeakMap<Step, StandingInstruction[]>();
function parsed(step: Step): StandingInstruction[] {
  let out = cache.get(step);
  if (!out) {
    out = step.text ? parseInstructions(step.index, step.text) : [];
    cache.set(step, out);
  }
  return out;
}
