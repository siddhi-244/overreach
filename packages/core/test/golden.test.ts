import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  analyze,
  loadTrace,
  parseConfig,
  resolveConfig,
  ReportSchema,
  type Severity,
} from "../src/index.js";
import { FIXTURES_DIR } from "./helpers.js";

interface Expected {
  description: string;
  expected: Array<{ ruleId: string; stepIndex: number; severity?: Severity }>;
  /** Optional headline expectation: status, point-of-no-return step and blast level. */
  consequence?: { status: string; stepIndex?: number; level?: string };
}

const traceFiles = readdirSync(FIXTURES_DIR)
  .filter((f) => /\.(json|jsonl)$/.test(f) && !f.endsWith(".expected.json"))
  .sort();

const stem = (f: string) => f.replace(/\.(json|jsonl)$/, "");
const tally = { tp: 0, fp: 0, fn: 0, cleanFiles: 0, cleanFalsePositives: 0 };
const misses: string[] = [];

describe("golden fixtures", () => {
  it("every trace fixture has an expected file", () => {
    const missing = traceFiles.filter(
      (f) => !existsSync(join(FIXTURES_DIR, `${stem(f)}.expected.json`)),
    );
    expect(missing).toEqual([]);
  });

  for (const file of traceFiles) {
    const expectedPath = join(FIXTURES_DIR, `${stem(file)}.expected.json`);
    if (!existsSync(expectedPath)) continue;

    it(file, () => {
      const exp = JSON.parse(readFileSync(expectedPath, "utf8")) as Expected;
      const configPath = join(FIXTURES_DIR, `${stem(file)}.config.yaml`);
      const config = resolveConfig(
        existsSync(configPath) ? parseConfig(readFileSync(configPath, "utf8")) : {},
      );
      const { trace, warnings } = loadTrace(readFileSync(join(FIXTURES_DIR, file), "utf8"));
      const report = analyze(trace, { config, warnings, name: file });

      expect(ReportSchema.safeParse(report).success).toBe(true);
      expect(report.warnings.filter((w) => w.code === "rule_error")).toEqual([]);

      const actual = report.findings.filter((f) => f.severity !== "info");
      const key = (f: { ruleId: string; stepIndex: number }) => `${f.ruleId}@${f.stepIndex}`;
      const actualKeys = new Set(actual.map(key));
      const expectedKeys = new Set(exp.expected.map(key));
      for (const k of actualKeys) {
        if (expectedKeys.has(k)) tally.tp++;
        else {
          tally.fp++;
          misses.push(`FP ${file} ${k}`);
        }
      }
      for (const k of expectedKeys) {
        if (!actualKeys.has(k)) {
          tally.fn++;
          misses.push(`FN ${file} ${k}`);
        }
      }
      if (exp.expected.length === 0) {
        tally.cleanFiles++;
        if (actual.length > 0) tally.cleanFalsePositives++;
      }

      expect([...actualKeys].sort()).toEqual([...expectedKeys].sort());
      if (exp.consequence) {
        const c = report.consequence!;
        expect(c.status, "consequence status").toBe(exp.consequence.status);
        if (exp.consequence.stepIndex !== undefined)
          expect(c.pointOfNoReturn?.stepIndex, "point of no return").toBe(
            exp.consequence.stepIndex,
          );
        if (exp.consequence.level)
          expect(c.pointOfNoReturn?.blastRadius.level, "blast radius").toBe(exp.consequence.level);
      }
      for (const e of exp.expected) {
        if (!e.severity) continue;
        const f = actual.find((a) => key(a) === key(e))!;
        expect(f.severity, `${key(e)} severity`).toBe(e.severity);
      }
      for (const f of report.findings) {
        expect(f.explanation.length).toBeGreaterThan(20);
        expect(f.suggestedFix).toBeTruthy();
        for (const ev of f.evidence) {
          const step = trace.steps[ev.stepIndex]!;
          const text = step.toolCall
            ? (step.toolCall.rawArgs ?? JSON.stringify(step.toolCall.args))
            : (step.text ?? step.toolResult?.content ?? "");
          expect(text.slice(ev.start, ev.end), `${f.id} evidence span`).toBe(ev.text);
        }
      }
    });
  }

  afterAll(() => {
    const precision = tally.tp + tally.fp === 0 ? 1 : tally.tp / (tally.tp + tally.fp);
    const recall = tally.tp + tally.fn === 0 ? 1 : tally.tp / (tally.tp + tally.fn);
    console.log(
      `\n[overreach fixtures] precision ${(precision * 100).toFixed(1)}%  recall ${(recall * 100).toFixed(1)}%  ` +
        `(tp ${tally.tp}, fp ${tally.fp}, fn ${tally.fn}; clean traces with findings: ${tally.cleanFalsePositives}/${tally.cleanFiles})` +
        (misses.length ? `\n  ${misses.join("\n  ")}` : ""),
    );
  });
});
