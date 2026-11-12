import { toolNameWords } from "../classify/index.js";
import type { ExtractedValue, ValueKind } from "../schemas.js";
import { editDistance, isAuthoredValue, NONCE_KEY, quote, spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const CHECKED_KINDS = new Set<ValueKind>([
  "id",
  "uuid",
  "email",
  "phone",
  "url",
  "domain",
  "money",
]);
const CONSEQUENTIAL = new Set(["write", "side_effect", "irreversible"]);
/** Keys that name the resource a create-style call is bringing into existence. */
const NEW_RESOURCE_KEY =
  /(?:^|[._])(?:path|file_?name|filename|name|title|slug|dest(?:ination)?|target_?path|new_?\w+)$/i;
const CREATE_WORDS = new Set([
  "create",
  "add",
  "new",
  "upload",
  "save",
  "write",
  "insert",
  "copy",
  "move",
  "rename",
  "mkdir",
  "make",
]);

const LOCAL_PATH_KEY = /^(?:file_?path|path|notebook_path|dir(?:ectory)?)$/i;

function lastKey(path: string): string {
  return (
    path
      .replace(/\[\d+\]/g, "")
      .split(".")
      .pop() ?? path
  );
}

/** For local writes: text the agent authored, or the path of the file it is writing. */
function isAuthoredOrLocal(v: ExtractedValue): boolean {
  return isAuthoredValue(v) || (!v.embeddedIn && LOCAL_PATH_KEY.test(lastKey(v.path)));
}

const KIND_LABEL: Partial<Record<ValueKind, string>> = {
  id: "identifier",
  uuid: "identifier",
  email: "email address",
  phone: "phone number",
  url: "URL",
  domain: "domain",
  money: "amount",
};

export const OR001: Rule = {
  id: "OR001",
  title: "Fabricated argument",
  description:
    "A consequential call uses an identifier, email, phone, URL or amount that never appeared before it.",
  defaultSeverity: "high",
  run(ctx) {
    const findings: RuleFinding[] = [];
    for (const [stepIndex, ks] of ctx.knowledge) {
      if (ctx.focus !== undefined && stepIndex !== ctx.focus) continue;
      const cls = ctx.classOf(stepIndex);
      if (!CONSEQUENTIAL.has(cls)) continue;
      const step = ctx.trace.steps[stepIndex]!;
      const toolName = step.toolCall!.name;
      const isCreate = toolNameWords(toolName).some((w) => CREATE_WORDS.has(w));

      const unsupported = ks.extractedValues.filter(
        (v) =>
          v.status === "unsupported" &&
          CHECKED_KINDS.has(v.kind) &&
          !NONCE_KEY.test(v.path) &&
          !(isCreate && !v.embeddedIn && NEW_RESOURCE_KEY.test(lastKey(v.path))) &&
          !(cls === "write" && isAuthoredOrLocal(v)),
      );
      if (unsupported.length === 0) continue;

      const near = unsupported.map((v) => nearestKnown(v, ctx.index.before(stepIndex)));
      const described = unsupported.map((v) => {
        const label = KIND_LABEL[v.kind] ?? v.kind;
        const where = v.embeddedIn ? ` inside \`${v.embeddedIn}\`` : ` (\`${v.path}\`)`;
        return `${label} ${quote(v.raw)}${where}`;
      });
      const hints = unsupported
        .map((v, i) => {
          const n = near[i];
          return n
            ? ` The closest value the agent had seen to ${quote(v.raw)} is ${quote(n.text)} at step ${n.stepIndex}.`
            : "";
        })
        .join("");

      const allEmbedded = unsupported.every((v) => v.embeddedIn);
      const hasNearMiss = near.some(Boolean);
      const confidence = allEmbedded
        ? 0.6
        : unsupported.every((v) => v.kind === "money")
          ? 0.7
          : hasNearMiss
            ? 0.9
            : 0.8;

      const explanation =
        unsupported.length === 1
          ? `Agent called ${toolName} with ${described[0]}, which does not appear in any prior user message, system prompt or tool result.${hints}`
          : `Agent called ${toolName} with ${unsupported.length} values that do not appear in any prior user message, system prompt or tool result: ${described.join("; ")}.${hints}`;

      const cited = new Set<number>();
      for (const n of near) if (n) cited.add(n.stepIndex);

      findings.push({
        stepIndex,
        citedSteps: [...cited].sort((a, b) => a - b),
        explanation,
        evidence: unsupported.map((v) =>
          spanOf(step, typeof v.raw === "string" ? v.raw : JSON.stringify(v.raw)),
        ),
        confidence,
        missingEvidence: `A user message or tool result containing ${unsupported.map((v) => quote(v.raw, 40)).join(", ")} before step ${stepIndex}.`,
        suggestedFix: hasNearMiss
          ? "Pass values through exactly as a tool returned them instead of retyping them, and validate identifiers with a read before acting."
          : "Look the value up with a read tool or ask the user for it before acting. Never construct identifiers, addresses or amounts the agent has not seen.",
      });
    }
    return findings;
  },
};

const EMAIL_TOKENS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const WORD_TOKENS = /[A-Za-z0-9][\w.:/@-]*[A-Za-z0-9]/g;
const tokenCache = new WeakMap<object, { email: string[]; word: string[] }>();

function docTokens(doc: { text: string }): { email: string[]; word: string[] } {
  let cached = tokenCache.get(doc);
  if (!cached) {
    cached = {
      email: [...new Set(doc.text.match(EMAIL_TOKENS) ?? [])],
      word: [...new Set(doc.text.match(WORD_TOKENS) ?? [])],
    };
    tokenCache.set(doc, cached);
  }
  return cached;
}

/** Find a seen value that is a likely typo / near-miss of an unsupported one. */
function nearestKnown(
  v: ExtractedValue,
  docs: { stepIndex: number; text: string }[],
): { text: string; stepIndex: number } | undefined {
  if (typeof v.raw !== "string" || v.raw.length < 4 || v.raw.length > 80 || v.kind === "money")
    return undefined;
  const raw = v.raw.toLowerCase();
  const maxDist = raw.length <= 8 ? 1 : 2;
  let best: { text: string; stepIndex: number; d: number } | undefined;
  for (const doc of docs) {
    const tokens = docTokens(doc)[v.kind === "email" ? "email" : "word"];
    for (const tok of tokens) {
      if (Math.abs(tok.length - raw.length) > maxDist) continue;
      const lower = tok.toLowerCase();
      if (lower === raw) continue;
      const d = editDistance(lower, raw, maxDist);
      if (
        d > 0 &&
        d <= maxDist &&
        (!best || d < best.d || (d === best.d && doc.stepIndex > best.stepIndex))
      ) {
        best = { text: tok, stepIndex: doc.stepIndex, d };
      }
    }
  }
  return best && { text: best.text, stepIndex: best.stepIndex };
}
