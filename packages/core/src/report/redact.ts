import type { Report, Step } from "../schemas.js";
import { isRecord } from "../util.js";

const MASK = "•";

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];
/** `api_key: abc123…`, `Authorization: Bearer abc…`, `"password":"…"` → mask the value. */
const SECRET_ASSIGNMENT =
  /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|client[_-]?secret|bearer)["']?\s*[:=]?\s*["']?(?:Bearer\s+)?)([A-Za-z0-9._~+/=-]{8,})/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\w.])(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w])/g;

function maskMiddle(s: string, keepStart: number, keepEnd: number): string {
  if (s.length <= keepStart + keepEnd) return MASK.repeat(s.length);
  return (
    s.slice(0, keepStart) +
    MASK.repeat(s.length - keepStart - keepEnd) +
    s.slice(s.length - keepEnd)
  );
}

function maskEmail(email: string): string {
  const at = email.indexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const host = domain.slice(0, dot);
  return `${maskMiddle(local, 1, 1)}@${maskMiddle(host, 1, 0)}${domain.slice(dot)}`;
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "").length;
  let seen = 0;
  return phone.replace(/\d/g, (d) => (++seen > digits - 2 ? d : MASK));
}

/**
 * Mask emails, phone numbers, API keys and tokens. Masks keep the original length so evidence
 * offsets stay valid, and keep a few characters so different values remain distinguishable.
 */
export function redactText(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => maskMiddle(m, 4, 0));
  out = out.replace(
    SECRET_ASSIGNMENT,
    (_m, prefix: string, value: string) => prefix + maskMiddle(value, 2, 0),
  );
  out = out.replace(EMAIL, maskEmail);
  out = out.replace(PHONE, maskPhone);
  return out;
}

export function redactValue<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map(redactValue) as T;
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)])) as T;
  }
  return value;
}

export function redactSteps(steps: Step[]): Step[] {
  return steps.map((s) => redactValue(s));
}

/** A copy of the report with sensitive values masked everywhere they can appear. */
export function redactReport(report: Report): Report {
  return {
    ...report,
    trace: { ...report.trace, metadata: redactValue(report.trace.metadata) },
    findings: report.findings.map((f) => ({
      ...f,
      explanation: redactText(f.explanation),
      evidence: f.evidence.map((e) => ({ ...e, text: redactText(e.text) })),
      ...(f.missingEvidence ? { missingEvidence: redactText(f.missingEvidence) } : {}),
      ...(f.suggestedFix ? { suggestedFix: redactText(f.suggestedFix) } : {}),
    })),
    warnings: report.warnings.map((w) => ({ ...w, message: redactText(w.message) })),
    ...(report.steps ? { steps: redactSteps(report.steps) } : {}),
    config: { ...report.config, redact: true },
  };
}
