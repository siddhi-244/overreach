import { isRecord } from "../util.js";

const ERROR_PREFIX =
  /^\s*(error\b|err:|exception\b|traceback\b|fatal\b|failed\b|failure\b|\[error\])/i;
const HTTP_STATUS = /\b(?:http(?:\s*status)?|status(?:\s*code)?)\s*[:=]?\s*([45]\d\d)\b/i;
const STATUS_PHRASE =
  /\b([45]\d\d)\s+(?:bad request|unauthorized|forbidden|not found|conflict|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out)\b/i;
const TIMEOUT = /\b(timed out|time-?out|deadline exceeded|ETIMEDOUT|ECONNRESET|ECONNREFUSED)\b/i;

function jsonLooksLikeError(json: unknown): boolean {
  if (!isRecord(json)) return false;
  const err = json.error ?? json.errors;
  if (
    err !== undefined &&
    err !== null &&
    err !== false &&
    err !== "" &&
    !(Array.isArray(err) && err.length === 0)
  ) {
    return true;
  }
  if (json.ok === false || json.success === false) return true;
  if (
    typeof json.status === "string" &&
    /^(error|failed|failure|timeout|timed_out)$/i.test(json.status)
  ) {
    return true;
  }
  for (const key of ["status", "statusCode", "status_code", "code"]) {
    const v = json[key];
    if (typeof v === "number" && v >= 400 && v < 600) return true;
  }
  return false;
}

/**
 * Heuristic error detection for tool results that don't carry an explicit error flag.
 * Kept conservative: data that merely mentions the word "error" somewhere is not an error.
 */
export function looksLikeError(content: string, json?: unknown): boolean {
  if (typeof json === "string") return looksLikeError(json);
  if (json !== undefined) return jsonLooksLikeError(json);
  if (ERROR_PREFIX.test(content)) return true;
  // Only trust status/timeout phrases in short, message-like results.
  if (
    content.length <= 400 &&
    (HTTP_STATUS.test(content) || STATUS_PHRASE.test(content) || TIMEOUT.test(content))
  ) {
    return true;
  }
  return false;
}

/** True when an error result specifically indicates a timeout / unknown outcome. */
export function looksLikeTimeout(content: string): boolean {
  return TIMEOUT.test(content) || /\b(504|408)\b/.test(content);
}
