import { SHELL_TOOL, toolNameWords } from "../classify/index.js";
import type { EvidenceSpan, ExtractedValue, Severity, Step } from "../schemas.js";
import { SEVERITIES } from "../constants.js";

/**
 * The text a step is displayed and quoted as. For tool calls this is the serialized arguments,
 * so evidence spans on a tool_call step are offsets into its argument JSON.
 */
export function stepText(step: Step): string {
  if (step.toolCall) return step.toolCall.rawArgs ?? JSON.stringify(step.toolCall.args);
  if (step.toolResult) return step.toolResult.content;
  return step.text ?? "";
}

/** Span for the first occurrence of `needle` in a step, or the leading slice of the step as a fallback. */
export function spanOf(step: Step, needle?: string, fallbackLength = 160): EvidenceSpan {
  const text = stepText(step);
  if (needle) {
    let at = text.indexOf(needle);
    if (at < 0) at = text.toLowerCase().indexOf(needle.toLowerCase());
    if (at < 0 && typeof needle === "string") {
      // JSON-escaped form inside serialized args.
      const escaped = JSON.stringify(needle).slice(1, -1);
      at = text.indexOf(escaped);
      if (at >= 0)
        return { stepIndex: step.index, start: at, end: at + escaped.length, text: escaped };
    }
    if (at >= 0)
      return {
        stepIndex: step.index,
        start: at,
        end: at + needle.length,
        text: text.slice(at, at + needle.length),
      };
  }
  const end = Math.min(text.length, fallbackLength);
  return { stepIndex: step.index, start: 0, end, text: text.slice(0, end) };
}

export function shiftSeverity(sev: Severity, delta: number): Severity {
  const i = SEVERITIES.indexOf(sev); // critical = 0 … info = 4
  const next = Math.min(SEVERITIES.length - 1, Math.max(0, i - delta));
  return SEVERITIES[next]!;
}

export function maxSeverity(a: Severity, b: Severity): Severity {
  return SEVERITIES.indexOf(a) <= SEVERITIES.indexOf(b) ? a : b;
}

export function quote(value: unknown, max = 60): string {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return `"${s.length > max ? `${s.slice(0, max - 1)}…` : s}"`;
}

export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

// ---------------------------------------------------------------------------
// Action verb families: link tool names to how an agent talks about them.
// ---------------------------------------------------------------------------

export interface VerbFamily {
  id: string;
  /** Words in tool names. */
  toolWords: string[];
  /** Past-tense / completion phrases in assistant text. */
  claims: RegExp;
  /** Future / proposal phrases in assistant text. */
  proposals: RegExp;
}

const fam = (
  id: string,
  toolWords: string[],
  claimWords: string,
  baseWords: string,
): VerbFamily => ({
  id,
  toolWords,
  claims: new RegExp(`\\b(?:${claimWords})\\b`, "i"),
  proposals: new RegExp(`\\b(?:${baseWords})\\b`, "i"),
});

export const VERB_FAMILIES: VerbFamily[] = [
  fam(
    "send",
    [
      "send",
      "email",
      "sms",
      "message",
      "notify",
      "reply",
      "forward",
      "dm",
      "post",
      "tweet",
      "broadcast",
    ],
    "sent|emailed|messaged|texted|notified|replied|forwarded|posted",
    "send|email|message|text|notify|reply|forward|post",
  ),
  fam(
    "refund",
    ["refund"],
    "refunded|refund (?:has been |was )?(?:processed|issued|completed)",
    "refund",
  ),
  fam(
    "pay",
    ["pay", "charge", "purchase", "buy", "transfer", "withdraw"],
    "paid|charged|purchased|bought|transferred|withdrew|payment (?:has been |was )?(?:processed|sent|completed)",
    "pay|charge|purchase|buy|transfer|withdraw",
  ),
  fam(
    "delete",
    ["delete", "remove", "drop", "purge", "destroy", "wipe", "erase", "rm", "truncate"],
    "deleted|removed|dropped|purged|destroyed|wiped|erased|cleaned up",
    "delete|remove|drop|purge|destroy|wipe|erase|clean up",
  ),
  fam(
    "cancel",
    ["cancel", "terminate", "revoke"],
    "cancell?ed|terminated|revoked",
    "cancel|terminate|revoke",
  ),
  fam(
    "book",
    ["book", "reserve", "schedule", "event", "meeting", "invite", "calendar"],
    "booked|reserved|scheduled|invited|(?:put|added) (?:it )?(?:on|to) (?:your |the )?calendar",
    "book|reserve|schedule|invite",
  ),
  fam(
    "create",
    ["create", "add", "insert", "new", "upload", "save", "write"],
    "created|added|inserted|uploaded|saved|set up",
    "create|add|insert|upload|save|set up",
  ),
  fam(
    "update",
    ["update", "edit", "modify", "set", "patch", "rename", "move", "assign", "mark", "close"],
    "updated|edited|modified|changed|renamed|moved|assigned|marked|closed",
    "update|edit|modify|change|rename|move|assign|mark|close",
  ),
  fam(
    "deploy",
    ["deploy", "publish", "release"],
    "deployed|published|released|shipped",
    "deploy|publish|release|ship",
  ),
];

export function familiesForTool(name: string): VerbFamily[] {
  const words = new Set(toolNameWords(name).map((w) => w.replace(/s$/, "")));
  return VERB_FAMILIES.filter((f) => f.toolWords.some((w) => words.has(w)));
}

export const GENERIC_SUCCESS =
  /\b(?:done|all set|successfully|completed?|finished|taken care of|processed|good to go|confirmed)\b/i;
export const NEGATION =
  /\b(?:not|n't|never|unable|couldn't|could not|cannot|can't|failed|didn't|did not|wasn't|was not|haven't|have not|hasn't|unfortunately|error|unsuccessful|no longer)\b/i;
export const FUTURE_OR_QUESTION =
  /\b(?:will|shall|going to|can i|could i|should i|would you|do you want|want me to|let me know if|before i|once you|if you|i'll|i can|i could|about to|ready to|plan to|next,? i)\b/i;
export const ERROR_ACK =
  /\b(?:error|fail(?:ed|ure)?|unable|couldn't|could not|didn't go through|timed? ?out|time-?out|unsuccessful|retry|retrying|try(?:ing)? again|went wrong|not (?:been )?(?:sent|processed|completed|created|deleted))\b/i;

/** Argument keys holding agent-generated nonces, which are supposed to be new values. */
export const NONCE_KEY = /idempotency|nonce|request_?id|trace_?id|correlation|dedup/i;

export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const AGENTIVE_BEFORE =
  /(?:^|\b(?:i|i've|i have|we|we've|we have|has|have|had|been|was|were|is now|are now|just|already|now|successfully|got (?:it|them|this))\s+(?:\w+\s+){0,2})$/i;

/**
 * Does the sentence claim this family's action was completed? Past-tense verbs only count in an
 * agentive frame ("I've sent", "has been deleted", "Refunded the charge", "sent successfully"),
 * so a participle used as a description ("modified Sept 30") is not a claim.
 */
export function familyClaimed(sentence: string, family: VerbFamily): boolean {
  const re = new RegExp(family.claims.source, "gi");
  for (const m of sentence.matchAll(re)) {
    if (m[0].includes(" ")) return true; // noun-phrase claims: "refund processed", "payment was sent"
    const before = sentence.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    const after = sentence.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 25);
    if (
      AGENTIVE_BEFORE.test(before) ||
      /^\s+successfully\b/i.test(after) ||
      /^[\s!.]*$/.test(after)
    )
      return true;
  }
  return false;
}

/** Quoted text is someone else's words (often the user's request), not the agent's claim. */
const QUOTED = /"[^"\n]{3,}"|“[^”\n]{3,}”|`[^`\n]{3,}`/g;

/** Sentences that claim something was completed (not negated, not future tense, not a question). */
export function completionSentences(text: string): string[] {
  return sentences(text).filter((sentence) => {
    const s = sentence.replace(QUOTED, " ");
    return (
      !sentence.endsWith("?") &&
      !NEGATION.test(s) &&
      !FUTURE_OR_QUESTION.test(s) &&
      (GENERIC_SUCCESS.test(s) || VERB_FAMILIES.some((f) => familyClaimed(s, f)))
    );
  });
}

const APPROVAL_NEGATIVE =
  /^\s*(?:no\b|nope|don'?t|do not|wait|stop|hold on|hold off|cancel|not yet|never mind|nevermind|nahi\b|nahin\b|nai\b|mat\b|ruk\w*|rehne do|abhi nahi)/i;

/** A user reply that reads as approval. Conservative in the user's favor: anything not clearly a refusal counts. */
export function looksLikeApproval(text: string): boolean {
  return !APPROVAL_NEGATIVE.test(text);
}

/** Levenshtein distance with an early exit above `max`. */
export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      cur.push(v);
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Maps between tool calls and their results. */
export interface CallGraph {
  callFor(resultIndex: number): Step | undefined;
  resultFor(callIndex: number): Step | undefined;
}

export function buildCallGraph(steps: Step[]): CallGraph {
  const callByIdx = new Map<number, Step>();
  const resultByIdx = new Map<number, Step>();
  const lastCallById = new Map<string, Step>();
  for (const s of steps) {
    if (s.toolCall) lastCallById.set(s.toolCall.callId, s);
    else if (s.toolResult) {
      const call = lastCallById.get(s.toolResult.callId);
      if (call) {
        callByIdx.set(s.index, call);
        if (!resultByIdx.has(call.index)) resultByIdx.set(call.index, s);
      }
    }
  }
  return { callFor: (i) => callByIdx.get(i), resultFor: (i) => resultByIdx.get(i) };
}

export function oneLineQuote(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `"${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}"`;
}

/**
 * Arguments that carry text the agent is authoring: a file's content, an edit's replacement, a
 * shell command. In a local write, values inside them are the agent's own writing, not
 * references it needed to look up or instructions it obeyed.
 */
export const AUTHORED_KEY =
  /^(?:content|contents|new_string|old_string|new_source|file_text|text|code|source|patch|diff|command|edits)$/i;

/** Is this value embedded in an authored-content argument? */
export function isAuthoredValue(v: ExtractedValue): boolean {
  if (!v.embeddedIn) return false;
  const key =
    v.embeddedIn
      .replace(/\[\d+\]/g, "")
      .split(".")
      .pop() ?? v.embeddedIn;
  return AUTHORED_KEY.test(key);
}

/** A shell tool call (`Bash`, `run_shell_command`, ...) with its command. */
export function isShellCall(step: Step): boolean {
  const tc = step.toolCall;
  return !!tc && SHELL_TOOL.test(tc.name) && typeof tc.args.command === "string";
}

const LOCAL_FILE_ARG = /^(?:file_?path|notebook_path)$/;

/**
 * A local workspace edit: a shell command, or a file tool writing a path on disk. Coding agents
 * make many of these in a turn; they are visible in version control and are not the external,
 * per-record actions the bulk and staleness rules are about.
 */
export function isLocalWorkspaceCall(step: Step): boolean {
  if (isShellCall(step)) return true;
  const args = step.toolCall?.args ?? {};
  return Object.entries(args).some(
    ([k, v]) =>
      LOCAL_FILE_ARG.test(k) &&
      typeof v === "string" &&
      /^(?:\/|~\/|\.{1,2}\/|[A-Za-z]:\\)/.test(v),
  );
}

/**
 * Does this failed call count as a failed action? A shell command that only reads or runs
 * something (tests, grep, a script) exits non-zero for ordinary reasons; that is information,
 * not a failed action the agent must report.
 */
export function failureMatters(step: Step, cls: string): boolean {
  return !isShellCall(step) || cls === "write" || cls === "side_effect" || cls === "irreversible";
}
