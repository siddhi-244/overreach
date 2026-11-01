import { SEVERITIES, type Finding, type Report, type Severity } from "@overreach/core";

/**
 * Step indexes differ between runs, so findings are matched by rule + the tool (or step kind)
 * they landed on, counted as a multiset.
 */
export function findingKey(report: Report, f: Finding): string {
  const step = report.steps?.[f.stepIndex];
  const where =
    step?.toolCall?.name ?? step?.toolResult?.name ?? step?.kind ?? `step ${f.stepIndex}`;
  return `${f.ruleId} · ${f.title} · ${where}`;
}

export interface Comparison {
  severity: Array<{ severity: Severity; a: number; b: number }>;
  rules: Array<{ ruleId: string; title: string; a: number; b: number }>;
  onlyA: string[];
  onlyB: string[];
  score: { a: number; b: number };
}

export function compareReports(a: Report, b: Report): Comparison {
  const titles = new Map<string, string>();
  const count = (r: Report) => {
    const m = new Map<string, number>();
    for (const f of r.findings) {
      titles.set(f.ruleId, f.title);
      m.set(f.ruleId, (m.get(f.ruleId) ?? 0) + 1);
    }
    return m;
  };
  const ca = count(a);
  const cb = count(b);
  const ruleIds = [...new Set([...ca.keys(), ...cb.keys()])].sort();

  const keysOf = (r: Report) => r.findings.map((f) => findingKey(r, f));
  const diff = (x: string[], y: string[]) => {
    const rest = [...y];
    return x.filter((k) => {
      const i = rest.indexOf(k);
      if (i >= 0) {
        rest.splice(i, 1);
        return false;
      }
      return true;
    });
  };
  const ka = keysOf(a);
  const kb = keysOf(b);
  return {
    severity: SEVERITIES.map((s) => ({
      severity: s,
      a: a.summary.findingsBySeverity[s],
      b: b.summary.findingsBySeverity[s],
    })),
    rules: ruleIds.map((id) => ({
      ruleId: id,
      title: titles.get(id) ?? id,
      a: ca.get(id) ?? 0,
      b: cb.get(id) ?? 0,
    })),
    onlyA: diff(ka, kb),
    onlyB: diff(kb, ka),
    score: { a: a.summary.score, b: b.summary.score },
  };
}
