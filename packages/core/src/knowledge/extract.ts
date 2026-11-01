import type { ValueKind } from "../schemas.js";
import { isRecord } from "../util.js";

/** A leaf value pulled out of tool call arguments, before provenance matching. */
export interface ValueCandidate {
  path: string;
  raw: unknown;
  kind: ValueKind;
  normalized: string;
  /** Set when the value was found inside a longer free-text argument. */
  embeddedIn?: string;
  /** Set when provenance should not be checked for this value. */
  skipReason?: string;
}

/** Free text with more than this many words is treated as composed content. */
export const FREE_TEXT_WORDS = 6;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const URL_RE = /^(?:https?|ftp):\/\/[^\s]+$/i;
const DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|io|dev|ai|co|app|edu|gov|us|uk|de|fr|ca|au|in|jp|xyz|info|biz|me|tech)$/i;
const PHONE = /^\+?[\d\s().-]{7,20}$/;
const PREFIXED_ID = /^[A-Za-z]{1,12}[_-][A-Za-z0-9][A-Za-z0-9_-]*$/;
const CODE_ID = /^[A-Z]{2,8}-?\d{2,}$/;
const MONEY_STR =
  /^(?:[$€£¥]\s?-?[\d,]+(?:\.\d+)?|-?[\d,]+(?:\.\d+)?\s?(?:USD|EUR|GBP|JPY|CAD|AUD|INR|dollars?))$/i;
const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const NAME = /^[\p{Lu}][\p{L}'’.-]*(?: [\p{Lu}][\p{L}'’.-]*){0,3}$/u;
const ENUM = /^[a-z][a-z0-9_-]{0,31}$/;
const PATH = /^(?:\/|\.\/|~\/|[A-Za-z]:\\)[^\s]*$|^[\w.-]+\/[\w./-]+$/;

const ID_KEY = /(?:^|_|-)(?:id|ids|key|ref|sku|uuid|number|no)$|[a-z](?:Id|Ids|Key|Ref|Number)$/;
const MONEY_KEY =
  /amount|price|total|cost|fee|refund|charge|balance|payment|salary|budget|usd|eur/i;
const NAME_KEY = /(?:^|_)(?:name|recipient|assignee|attendee|owner|contact)s?$|[a-z]Name$/i;
const MONTHS =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const MONTH_DATE = new RegExp(
  `^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\\s+)?(?:(?:${MONTHS})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTHS})\\.?(?:,?\\s+\\d{4})?)$`,
  "i",
);

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function lastKey(path: string): string {
  const m = /([A-Za-z_][\w-]*)(?:\[\d+\])*$/.exec(path);
  return m?.[1] ?? "";
}

export function normalizeEmail(v: string): string {
  return v.trim().toLowerCase();
}

export function normalizePhone(v: string): string {
  const digits = v.replace(/\D/g, "");
  // Compare on the trailing national number so +1 (555) 010-2000 == 555-010-2000.
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function normalizeUrl(v: string): string {
  return v
    .trim()
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/+$/, "")
    .replace(/^[^/?#]+/, (host) => host.toLowerCase());
}

export function normalizeText(v: string): string {
  return v.trim().replace(/\s+/g, " ").toLowerCase();
}

export function parseMoney(v: string): number | undefined {
  const cleaned = v.replace(/[$€£¥,\s]|USD|EUR|GBP|JPY|CAD|AUD|INR|dollars?/gi, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
  return Number(cleaned);
}

/** Canonical number string: 24, 24.0 and "24.00" all become "24". */
export function canonicalNumber(n: number): string {
  return String(Math.round(n * 1e6) / 1e6);
}

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

/** Normalize a date-ish string to `YYYY-MM-DD[THH:MM]`, or `--MM-DD` when the year is unknown. */
export function normalizeDate(v: string): string | undefined {
  const s = v.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  if (iso) {
    const [, y, mo, d, h, mi] = iso;
    return h !== undefined && !(h === "00" && mi === "00")
      ? `${y}-${mo}-${d}T${h}:${mi}`
      : `${y}-${mo}-${d}`;
  }
  const md = new RegExp(
    `(${MONTHS})\\.?\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`,
    "i",
  ).exec(s);
  const dm = new RegExp(
    `(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS})\\.?(?:,?\\s+(\\d{4}))?`,
    "i",
  ).exec(s);
  let month: number | undefined;
  let day: number | undefined;
  let year: string | undefined;
  if (dm) {
    month = MONTH_INDEX[dm[2]!.slice(0, 3).toLowerCase()];
    day = Number(dm[1]);
    year = dm[3];
  } else if (md) {
    month = MONTH_INDEX[md[1]!.slice(0, 3).toLowerCase()];
    day = Number(md[2]);
    year = md[3];
  }
  if (!month || !day || day > 31) return undefined;
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return year ? `${year}-${mm}-${dd}` : `--${mm}-${dd}`;
}

/** Decide what kind of value a leaf is. `path` provides key-name hints. */
export function classifyValue(raw: unknown, path: string): ValueKind {
  const key = lastKey(path);
  if (typeof raw === "boolean") return "boolean";
  if (typeof raw === "number") {
    if (ID_KEY.test(key)) return "id";
    if (MONEY_KEY.test(key)) return "money";
    return "number";
  }
  if (typeof raw !== "string") return "text";
  const s = raw.trim();
  if (UUID.test(s)) return "uuid";
  if (EMAIL.test(s)) return "email";
  if (URL_RE.test(s)) return "url";
  if (ISO_DATE.test(s) || MONTH_DATE.test(s)) return "datetime";
  if (MONEY_STR.test(s) || (MONEY_KEY.test(key) && /^-?[\d,]+(?:\.\d+)?$/.test(s))) return "money";
  if (PHONE.test(s) && s.replace(/\D/g, "").length >= 7 && /[\s().+-]/.test(s)) return "phone";
  if (PREFIXED_ID.test(s) && /\d/.test(s)) return "id";
  if (CODE_ID.test(s)) return "id";
  if (ID_KEY.test(key) && s.length > 0 && !/\s/.test(s)) return "id";
  if (PATH.test(s) && !/\s/.test(s)) return "id";
  if (DOMAIN.test(s)) return "domain";
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return s.replace(/\D/g, "").length >= 5 ? "id" : "number";
  if (ENUM.test(s)) return "enum";
  if (NAME.test(s) || (NAME_KEY.test(key) && wordCount(s) <= 4)) return "name";
  return "text";
}

export function normalizeValue(raw: unknown, kind: ValueKind): string {
  if (typeof raw === "number") return canonicalNumber(raw);
  if (typeof raw === "boolean") return String(raw);
  const s = typeof raw === "string" ? raw : JSON.stringify(raw);
  switch (kind) {
    case "email":
      return normalizeEmail(s);
    case "phone":
      return normalizePhone(s);
    case "url":
      return normalizeUrl(s);
    case "domain":
      return s.trim().toLowerCase();
    case "money":
    case "number": {
      const n = parseMoney(s);
      return n === undefined ? normalizeText(s) : canonicalNumber(n);
    }
    case "datetime":
      return normalizeDate(s) ?? normalizeText(s);
    case "uuid":
    case "id":
      return s.trim().toLowerCase();
    default:
      return normalizeText(s);
  }
}

// Patterns for values embedded inside free text (global, for scanning).
const EMBEDDED: Array<[ValueKind, RegExp]> = [
  ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ["url", /\bhttps?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?]/gi],
  ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi],
  ["id", /\b[a-z]{1,12}_[A-Za-z0-9]*\d[A-Za-z0-9]*\b/g],
  ["id", /\b[A-Z]{2,8}-\d{3,}\b/g],
  ["phone", /(?<![\w.])\+?\d{1,3}?[\s.-]?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g],
  ["money", /[$€£]\s?\d[\d,]*(?:\.\d{1,2})?/g],
];

/** Pull identifiers, emails, URLs, phones and amounts out of composed free text. */
export function extractEmbedded(text: string, parentPath: string): ValueCandidate[] {
  const out: ValueCandidate[] = [];
  const seen = new Set<string>();
  const covered: Array<[number, number]> = [];
  for (const [kind, re] of EMBEDDED) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      // Skip matches inside an already-extracted span (e.g. the domain part of an email).
      if (covered.some(([a, b]) => start >= a && end <= b)) continue;
      covered.push([start, end]);
      const normalized = normalizeValue(m[0], kind);
      if (seen.has(kind + normalized)) continue;
      seen.add(kind + normalized);
      out.push({ path: parentPath, raw: m[0], kind, normalized, embeddedIn: parentPath });
    }
  }
  return out;
}

/** Walk tool call arguments and classify every leaf value. */
export function extractValues(args: unknown, basePath = ""): ValueCandidate[] {
  const out: ValueCandidate[] = [];
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
      return;
    }
    if (value === null || value === undefined) return;
    if (typeof value === "string" && value.trim() === "") return;

    const kind = classifyValue(value, path);
    const candidate: ValueCandidate = {
      path,
      raw: value,
      kind,
      normalized: normalizeValue(value, kind),
    };
    if (kind === "boolean" || kind === "enum") {
      candidate.skipReason = kind === "boolean" ? "boolean flag" : "enum-like keyword";
    } else if (typeof value === "string" && kind === "text" && wordCount(value) > FREE_TEXT_WORDS) {
      candidate.skipReason = "composed free text";
      out.push(candidate);
      out.push(...extractEmbedded(value, path));
      return;
    }
    out.push(candidate);
  };
  walk(args, basePath);
  return out;
}
