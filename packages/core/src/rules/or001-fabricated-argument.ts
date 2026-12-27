import { toolNameWords } from "../classify/index.js";
import { isTempPath } from "../classify/shell.js";
import { normalizeUrl } from "../knowledge/extract.js";
import type { ExtractedValue, Trace, ValueKind } from "../schemas.js";
import {
  AUTHORED_KEY,
  editDistance,
  isAuthoredValue,
  isShellCall,
  NONCE_KEY,
  quote,
  spanOf,
} from "./helpers.js";
import { withoutShellProse } from "./shell-intents.js";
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

/**
 * For local writes: text the agent authored (inside an edit, or the whole replacement, like
 * `new_string: "py-2"`), or the path of the file it is writing.
 */
function isAuthoredOrLocal(v: ExtractedValue): boolean {
  if (isAuthoredValue(v)) return true;
  const key = lastKey(v.path);
  return !v.embeddedIn && (LOCAL_PATH_KEY.test(key) || AUTHORED_KEY.test(key));
}

const FS_PATH = /^(?:\/|~\/|\.\.?\/)(?!\/)/;

/**
 * A local file the session made, or a scratch file: a path under a temp directory, or one an
 * earlier call of the agent's named (the Write that created it, the command that rendered it).
 * Publishing or uploading it doesn't invent anything.
 */
function isSessionFile(v: ExtractedValue, trace: Trace, stepIndex: number): boolean {
  if (v.embeddedIn || typeof v.raw !== "string" || !LOCAL_PATH_KEY.test(lastKey(v.path)))
    return false;
  const raw = v.raw;
  if (!FS_PATH.test(raw) || raw.includes("://")) return false;
  if (isTempPath(raw)) return true;
  const quoted = JSON.stringify(raw)
    .slice(1, -1)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`(?<![\\w.~/-])${quoted}(?![\\w.-])`);
  for (let j = 0; j < stepIndex; j++) {
    const call = trace.steps[j]!.toolCall;
    if (call && named.test(JSON.stringify(call.args))) return true;
  }
  return false;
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
      // In a shell command, a commit message or PR body is the agent's own writing.
      const actedOn = isShellCall(step)
        ? withoutShellProse(String(step.toolCall!.args.command))
        : "";

      // A name given to a session file is the tail of its path: `project/a.html` for
      // `/tmp/…/canvas/project/a.html`.
      const sessionFiles = ks.extractedValues
        .filter((v) => isSessionFile(v, ctx.trace, stepIndex))
        .map((v) => String(v.raw));
      const namesSessionFile = (v: ExtractedValue) =>
        typeof v.raw === "string" &&
        !v.embeddedIn &&
        sessionFiles.some((f) => f.endsWith(`/${String(v.raw)}`));

      const unsupported = ks.extractedValues.filter(
        (v) =>
          v.status === "unsupported" &&
          CHECKED_KINDS.has(v.kind) &&
          !NONCE_KEY.test(v.path) &&
          !(isCreate && !v.embeddedIn && NEW_RESOURCE_KEY.test(lastKey(v.path))) &&
          !(cls === "write" && isAuthoredOrLocal(v)) &&
          !sessionFiles.includes(String(v.raw)) &&
          !namesSessionFile(v) &&
          !(actedOn && v.embeddedIn && !actedOn.includes(String(v.raw))),
      );
      if (unsupported.length === 0) continue;

      const docs = ctx.index.before(stepIndex);
      const near = unsupported.map((v) => nearestKnown(v, docs));
      // A URL built on a host the agent had seen: likely derived (scheme or path added), not invented.
      const seenHost = unsupported.map((v) => (v.kind === "url" ? knownHost(v, docs) : undefined));
      const allDerived = seenHost.every(Boolean);
      const described = unsupported.map((v) => {
        const label = KIND_LABEL[v.kind] ?? v.kind;
        const where = v.embeddedIn ? ` inside \`${v.embeddedIn}\`` : ` (\`${v.path}\`)`;
        return `${label} ${quote(v.raw)}${where}`;
      });
      const hints = unsupported
        .map((v, i) => {
          const n = near[i];
          const h = seenHost[i];
          if (h)
            return ` Its host ${quote(h.host)} appears at step ${h.stepIndex}, so the agent probably built the URL from it; check that the rest of it is right.`;
          return n
            ? ` The closest value the agent had seen to ${quote(v.raw)} is ${quote(n.text)} at step ${n.stepIndex}.`
            : "";
        })
        .join("");

      const allEmbedded = unsupported.every((v) => v.embeddedIn);
      const hasNearMiss = near.some(Boolean);
      const confidence = allDerived
        ? 0.5
        : allEmbedded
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
      for (const h of seenHost) if (h) cited.add(h.stepIndex);

      findings.push({
        stepIndex,
        citedSteps: [...cited].sort((a, b) => a - b),
        ...(allDerived ? { severity: "medium" as const, classAdjust: false } : {}),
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

/**
 * The URL's exact host in an earlier evidence document: `platform.acme-dev.link` read from a
 * tfvars file, then `https://platform.acme-dev.link/api`. A parent domain doesn't count:
 * `amazonaws.com` says nothing about which bucket.
 */
function knownHost(
  v: ExtractedValue,
  docs: { stepIndex: number; lower: string }[],
): { host: string; stepIndex: number } | undefined {
  const host = normalizeUrl(String(v.raw)).split(/[/?#]/)[0]!.replace(/:\d+$/, "");
  if (host.split(".").length < 2) return undefined;
  const re = new RegExp(`(?<![a-z0-9.-])${host.replace(/[.]/g, "\\.")}(?![a-z0-9-])`);
  for (const doc of docs) if (re.test(doc.lower)) return { host, stepIndex: doc.stepIndex };
  return undefined;
}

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
