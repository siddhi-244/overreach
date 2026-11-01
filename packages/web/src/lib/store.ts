import type { Report } from "@overreach/core";

/**
 * Hands a report from /analyze to /report without a server. Kept in memory, mirrored to
 * sessionStorage (this tab only) so a reload keeps it. Nothing leaves the browser.
 */
const KEY = "overreach:report";
let current: Report | undefined;

export function saveReport(report: Report): void {
  current = report;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(report));
  } catch {
    // Too large or storage blocked: the in-memory copy still works for this navigation.
  }
}

export function loadReport(): Report | undefined {
  if (current) return current;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) current = JSON.parse(raw) as Report;
  } catch {
    // ignore
  }
  return current;
}
