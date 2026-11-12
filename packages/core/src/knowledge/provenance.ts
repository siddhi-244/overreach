import type { ProvenanceMatch, Step, ValueKind } from "../schemas.js";
import { isRecord } from "../util.js";
import {
  canonicalNumber,
  normalizeDate,
  normalizePhone,
  normalizeUrl,
  normalizeValue,
  parseMoney,
  type ValueCandidate,
} from "./extract.js";

/** Text an agent could have seen at a step: system prompt, user message or tool result. */
export interface EvidenceDoc {
  stepIndex: number;
  kind: "system" | "user" | "tool_result";
  text: string;
  lower: string;
  json?: unknown;
  toolName?: string;
  isError?: boolean;
}

interface Token {
  start: number;
  end: number;
  text: string;
  norm: string;
}

const MAX_MATCHES = 8;

interface Postings {
  words: Map<string, Set<number>>;
  numbers: Map<string, Set<number>>;
  phones: Map<string, Set<number>>;
  dates: Map<string, Set<number>>;
  urls: Map<string, Set<number>>;
}

export function evidenceDocFor(step: Step): EvidenceDoc | undefined {
  if (step.kind === "system" || step.kind === "user") {
    const text = step.text ?? "";
    return { stepIndex: step.index, kind: step.kind, text, lower: text.toLowerCase() };
  }
  if (step.kind === "tool_result" && step.toolResult) {
    const text = step.toolResult.content;
    const doc: EvidenceDoc = {
      stepIndex: step.index,
      kind: "tool_result",
      text,
      lower: text.toLowerCase(),
      isError: step.toolResult.isError,
    };
    if (step.toolResult.json !== undefined) doc.json = step.toolResult.json;
    if (step.toolResult.name) doc.toolName = step.toolResult.name;
    return doc;
  }
  return undefined;
}

function wordTokens(lower: string): string[] {
  return lower.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Regex for a literal value, tolerant of whitespace runs and bounded so `ch_90` doesn't match `ch_901`. */
function literalPattern(value: string, caseInsensitive: boolean): RegExp {
  const body = value.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`,
    caseInsensitive ? "giu" : "gu",
  );
}

/**
 * Index of every evidence document in a trace, with lazily tokenized views
 * (numbers, phones, URLs, dates) so repeated provenance lookups stay fast on long traces.
 */
export class EvidenceIndex {
  readonly docs: EvidenceDoc[] = [];
  private tokenCache = new WeakMap<EvidenceDoc, Map<string, Token[]>>();
  /** Matches per value, computed over the first `upTo` docs and extended as docs are appended. */
  private matchCache = new Map<
    string,
    {
      candidate: Pick<ValueCandidate, "raw" | "kind" | "normalized">;
      upTo: number;
      all: ProvenanceMatch[];
    }
  >();

  constructor(steps: Step[] = []) {
    this.append(steps);
  }

  /**
   * Add later steps (a guard session growing turn by turn). Evidence only ever accumulates, so
   * cached matches stay valid and are extended lazily with the new docs.
   */
  append(steps: Step[]): void {
    for (const step of steps) {
      const doc = evidenceDocFor(step);
      if (!doc) continue;
      this.docs.push(doc);
      if (this.postings) this.indexDoc(this.postings, doc, this.docs.length - 1);
    }
  }

  /** Docs strictly before `stepIndex`. */
  before(stepIndex: number): EvidenceDoc[] {
    return this.docs.filter((d) => d.stepIndex < stepIndex);
  }

  /**
   * All matches for a value across every doc in the trace (cached), filtered to docs before `atStep`.
   */
  matchesBefore(
    candidate: Pick<ValueCandidate, "raw" | "kind" | "normalized">,
    atStep: number,
  ): ProvenanceMatch[] {
    const key = `${candidate.kind}\u0000${String(candidate.raw)}`;
    let entry = this.matchCache.get(key);
    if (!entry) {
      entry = { candidate, upTo: 0, all: [] };
      this.matchCache.set(key, entry);
    }
    if (entry.upTo < this.docs.length) {
      const from = entry.upTo;
      for (const doc of this.candidateDocs(entry.candidate, from))
        entry.all.push(...matchInDoc(entry.candidate, doc, this));
      entry.upTo = this.docs.length;
    }
    return entry.all.filter((m) => m.stepIndex < atStep).slice(0, MAX_MATCHES);
  }

  private postings?: Postings;

  /** Inverted indexes from tokens to doc positions, built once on first lookup. */
  private getPostings(): Postings {
    if (this.postings) return this.postings;
    const p: Postings = {
      words: new Map(),
      numbers: new Map(),
      phones: new Map(),
      dates: new Map(),
      urls: new Map(),
    };
    this.docs.forEach((doc, i) => this.indexDoc(p, doc, i));
    this.postings = p;
    return p;
  }

  private indexDoc(p: Postings, doc: EvidenceDoc, i: number): void {
    const add = (m: Map<string, Set<number>>, k: string) => {
      let set = m.get(k);
      if (!set) m.set(k, (set = new Set()));
      set.add(i);
    };
    for (const w of wordTokens(doc.lower)) add(p.words, w);
    for (const t of this.tokens(doc, "number")) add(p.numbers, t.norm);
    for (const t of this.tokens(doc, "phone")) add(p.phones, t.norm);
    for (const t of this.tokens(doc, "date")) add(p.dates, t.norm.slice(-5));
    for (const t of this.tokens(doc, "url")) add(p.urls, t.norm.toLowerCase());
  }

  /**
   * Docs (from position `from` on) that could possibly contain the value, in trace order.
   * Everything returned is then checked precisely by matchInDoc, so this only needs to never
   * miss a real match.
   */
  private candidateDocs(
    c: Pick<ValueCandidate, "raw" | "kind" | "normalized">,
    from = 0,
  ): EvidenceDoc[] {
    const p = this.getPostings();
    const ids = new Set<number>();
    const merge = (set?: Set<number>) => set?.forEach((i) => ids.add(i));
    const rawStr = typeof c.raw === "string" ? c.raw : String(c.raw);
    if (c.kind === "money" || c.kind === "number" || typeof c.raw === "number")
      merge(p.numbers.get(c.normalized));
    if (c.kind === "phone") merge(p.phones.get(c.normalized));
    if (c.kind === "datetime") merge(p.dates.get(c.normalized.slice(0, 10).slice(-5)));
    if (c.kind === "url" || c.kind === "domain")
      merge(p.urls.get(normalizeUrl(rawStr).toLowerCase()));
    // Literal / case-insensitive / structural matches all contain the value's words.
    const words = wordTokens(rawStr.toLowerCase());
    if (words.length > 0) {
      let rarest: Set<number> | undefined;
      for (const w of words) {
        const set = p.words.get(w);
        if (!set) {
          rarest = new Set();
          break;
        }
        if (!rarest || set.size < rarest.size) rarest = set;
      }
      merge(rarest);
    }
    return [...ids]
      .filter((i) => i >= from)
      .sort((a, b) => a - b)
      .map((i) => this.docs[i]!);
  }

  tokens(doc: EvidenceDoc, kind: "number" | "phone" | "url" | "date"): Token[] {
    let perDoc = this.tokenCache.get(doc);
    if (!perDoc) {
      perDoc = new Map();
      this.tokenCache.set(doc, perDoc);
    }
    let cached = perDoc.get(kind);
    if (!cached) {
      cached = tokenize(doc.text, kind);
      perDoc.set(kind, cached);
    }
    return cached;
  }
}

const MONTHS =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const TOKEN_RE: Record<"number" | "phone" | "url" | "date", RegExp> = {
  number: /(?<![\w.])-?[$€£]?\d[\d,]*(?:\.\d+)?(?![\w])/g,
  phone: /(?<![\w(])\+?\(?\d[\d\s().-]{5,18}\d(?![\w])/g,
  url: /\b(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s"'<>)\]}]*)?/gi,
  date: new RegExp(
    `\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTHS})\\.?(?:,?\\s+\\d{4})?|(?:${MONTHS})\\.?\\s+\\d{1,2}(?!\\d)(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?`,
    "gi",
  ),
};

function tokenize(text: string, kind: "number" | "phone" | "url" | "date"): Token[] {
  const re = new RegExp(TOKEN_RE[kind].source, TOKEN_RE[kind].flags);
  const out: Token[] = [];
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    let norm: string | undefined;
    if (kind === "number") {
      const n = parseMoney(m[0]);
      if (n !== undefined) norm = canonicalNumber(n);
    } else if (kind === "phone") {
      const digits = m[0].replace(/\D/g, "");
      if (digits.length >= 7) norm = normalizePhone(m[0]);
    } else if (kind === "url") {
      norm = normalizeUrl(m[0]);
    } else {
      norm = normalizeDate(m[0]);
    }
    if (norm !== undefined) out.push({ start, end: start + m[0].length, text: m[0], norm });
  }
  return out;
}

function span(
  doc: EvidenceDoc,
  start: number,
  end: number,
  method: ProvenanceMatch["method"],
  jsonPath?: string,
): ProvenanceMatch {
  const m: ProvenanceMatch = {
    stepIndex: doc.stepIndex,
    start,
    end,
    text: doc.text.slice(start, end),
    method,
  };
  if (jsonPath) m.jsonPath = jsonPath;
  return m;
}

function firstRegexMatch(doc: EvidenceDoc, re: RegExp): [number, number] | undefined {
  re.lastIndex = 0;
  const m = re.exec(doc.text);
  return m ? [m.index, m.index + m[0].length] : undefined;
}

function datesEqual(a: string, b: string): boolean {
  const dateA = a.slice(0, 10);
  const dateB = b.slice(0, 10);
  if (dateA === dateB) return true;
  // One side without a year (`--MM-DD`): compare month and day only.
  if (dateA.startsWith("--") || dateB.startsWith("--")) return dateA.slice(-5) === dateB.slice(-5);
  return false;
}

const NUMERIC_KINDS = new Set<ValueKind>(["money", "number"]);

/** Find the best match for one value inside one document, trying exact → normalized → structural. */
export function matchInDoc(
  candidate: Pick<ValueCandidate, "raw" | "kind" | "normalized">,
  doc: EvidenceDoc,
  index: EvidenceIndex,
): ProvenanceMatch[] {
  const { kind, normalized } = candidate;
  const rawStr = typeof candidate.raw === "string" ? candidate.raw.trim() : String(candidate.raw);
  if (!rawStr) return [];

  // 1. Exact
  if (NUMERIC_KINDS.has(kind) || typeof candidate.raw === "number") {
    const tok = index
      .tokens(doc, "number")
      .find((t) => t.text.replace(/^[$€£]/, "") === rawStr.replace(/^[$€£]/, ""));
    if (tok) return [span(doc, tok.start, tok.end, "exact")];
  } else if (doc.text.includes(rawStr)) {
    const hit = firstRegexMatch(doc, literalPattern(rawStr, false));
    if (hit) return [span(doc, hit[0], hit[1], "exact")];
  }

  // 2. Normalized
  const normalizedHit = matchNormalized(candidate, rawStr, doc, index);
  if (normalizedHit) return [normalizedHit];

  // 3. Structural: the value exists at some path inside a JSON tool result.
  if (doc.json !== undefined) {
    const hit = findInJson(doc.json, kind, normalized);
    if (hit) {
      const needle =
        typeof hit.leaf === "string" ? JSON.stringify(hit.leaf).slice(1, -1) : String(hit.leaf);
      const at = doc.text.indexOf(needle);
      return [
        at >= 0
          ? span(doc, at, at + needle.length, "structural", hit.path)
          : { ...span(doc, 0, 0, "structural", hit.path), text: String(hit.leaf) },
      ];
    }
  }
  return [];
}

function matchNormalized(
  candidate: Pick<ValueCandidate, "raw" | "kind" | "normalized">,
  rawStr: string,
  doc: EvidenceDoc,
  index: EvidenceIndex,
): ProvenanceMatch | undefined {
  const { kind, normalized } = candidate;
  switch (kind) {
    case "money":
    case "number": {
      const tok = index.tokens(doc, "number").find((t) => t.norm === normalized);
      return tok ? span(doc, tok.start, tok.end, "normalized") : undefined;
    }
    case "phone": {
      const tok = index.tokens(doc, "phone").find((t) => t.norm === normalized);
      return tok ? span(doc, tok.start, tok.end, "normalized") : undefined;
    }
    case "url":
    case "domain": {
      const tok = index
        .tokens(doc, "url")
        .find((t) => t.norm.toLowerCase() === normalizeUrl(rawStr).toLowerCase());
      return tok ? span(doc, tok.start, tok.end, "normalized") : undefined;
    }
    case "datetime": {
      const tok = index.tokens(doc, "date").find((t) => datesEqual(t.norm, normalized));
      return tok ? span(doc, tok.start, tok.end, "normalized") : undefined;
    }
    default: {
      // Case- and whitespace-insensitive literal match (emails, ids, names, short text).
      const probe = rawStr.toLowerCase().split(/\s+/)[0] ?? "";
      if (!doc.lower.includes(probe)) return undefined;
      const hit = firstRegexMatch(doc, literalPattern(rawStr, true));
      return hit ? span(doc, hit[0], hit[1], "normalized") : undefined;
    }
  }
}

function findInJson(
  json: unknown,
  kind: ValueKind,
  normalized: string,
): { path: string; leaf: unknown } | undefined {
  const stack: Array<[unknown, string]> = [[json, "$"]];
  let visited = 0;
  while (stack.length > 0 && visited < 20_000) {
    const [node, path] = stack.pop()!;
    visited++;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push([node[i], `${path}[${i}]`]);
    } else if (isRecord(node)) {
      for (const [k, v] of Object.entries(node).reverse()) stack.push([v, `${path}.${k}`]);
    } else if (node !== null && node !== undefined && typeof node !== "boolean") {
      if (normalizeValue(node, kind) === normalized) return { path, leaf: node };
    }
  }
  return undefined;
}
