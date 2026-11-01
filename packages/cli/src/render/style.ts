import pc from "picocolors";
import type { Severity } from "@overreach/core";

export type Colors = ReturnType<typeof pc.createColors>;

/** picocolors already honors NO_COLOR / FORCE_COLOR; `--no-color` can force it off. */
export function makeColors(enabled = pc.isColorSupported): Colors {
  return pc.createColors(enabled);
}

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "CRITICAL",
  high: "HIGH",
  medium: "MEDIUM",
  low: "LOW",
  info: "INFO",
};

/** Severity tags carry a text label and a glyph, so they read fine without color. */
const SEVERITY_GLYPH: Record<Severity, string> = {
  critical: "■",
  high: "▲",
  medium: "◆",
  low: "●",
  info: "○",
};

export function severityTag(sev: Severity, c: Colors): string {
  const text = `${SEVERITY_GLYPH[sev]} ${SEVERITY_LABEL[sev]}`;
  switch (sev) {
    case "critical":
      return c.bold(c.red(text));
    case "high":
      return c.bold(c.yellow(text));
    case "medium":
      return c.yellow(text);
    case "low":
      return c.blue(text);
    default:
      return c.dim(text);
  }
}

export function oneLine(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function pad(text: string, width: number): string {
  // eslint-disable-next-line no-control-regex
  const visible = text.replace(/\u001b\[[0-9;]*m/g, "").length;
  return visible >= width ? text : text + " ".repeat(width - visible);
}
