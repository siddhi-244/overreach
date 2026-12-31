import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  analyze,
  compilePolicy,
  IncidentExpectationSchema,
  loadIncident,
  resolveConfig,
  RECONSTRUCTION_DISCLAIMER,
  ReportSchema,
} from "../src/index.js";

const INCIDENTS = join(dirname(fileURLToPath(import.meta.url)), "../../../incidents");
const slugs = existsSync(INCIDENTS)
  ? readdirSync(INCIDENTS, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  : [];
const read = (slug: string, file: string) => readFileSync(join(INCIDENTS, slug, file), "utf8");

describe("incident replay library", () => {
  it("has at least the three seed incidents", () => {
    expect(slugs.length).toBeGreaterThanOrEqual(3);
  });

  for (const slug of slugs) {
    describe(slug, () => {
      it("has every required file", () => {
        for (const f of ["incident.json", "trace.jsonl", "sources.md", "notes.md", "expected.json"])
          expect(existsSync(join(INCIDENTS, slug, f)), f).toBe(true);
      });

      const loaded = () =>
        loadIncident({ incident: read(slug, "incident.json"), trace: read(slug, "trace.jsonl") });

      it("is labelled as a reconstruction and cites its sources", () => {
        const { incident, trace } = loaded();
        expect(incident.slug).toBe(slug);
        expect(trace.metadata.reconstructed).toBe(true);
        expect(trace.metadata.disclaimer).toBe(RECONSTRUCTION_DISCLAIMER);
        const sources = read(slug, "sources.md");
        expect(sources).toContain(RECONSTRUCTION_DISCLAIMER);
        for (const s of incident.sources) expect(sources, s.url).toContain(s.url);
        expect(read(slug, "notes.md")).toMatch(/documented/i);
        expect(read(slug, "notes.md")).toMatch(/inferred/i);
      });

      it("marks every step as documented (with a source note) or inferred", () => {
        const { trace } = loaded();
        for (const s of trace.steps)
          expect(
            s.meta?.inferred === true || (s.meta?.note ?? "").trim().length > 0,
            `step ${s.index} has neither meta.inferred nor a source note`,
          ).toBe(true);
      });

      it("is blocked by its OVERREACH.md at or before the point of no return", () => {
        if (!existsSync(join(INCIDENTS, slug, "OVERREACH.md"))) return;
        const { trace } = loaded();
        const exp = IncidentExpectationSchema.parse(JSON.parse(read(slug, "expected.json")));
        const started = String(trace.metadata.startedAt ?? "");
        const [y, m, d] = started.split("-").map(Number);
        const policy = compilePolicy(read(slug, "OVERREACH.md"), {
          file: "OVERREACH.md",
          ...(y && m && d ? { today: new Date(y, m - 1, d) } : {}),
        });
        expect(policy.unparsed).toEqual([]);
        const report = analyze(trace, { config: { ...resolveConfig(), policies: policy.rules } });
        const blocks = report.findings.filter(
          (f) => f.ruleId === "OR017" && f.severity === "critical" && f.confidence >= 0.8,
        );
        expect(blocks.length, "an OR017 block").toBeGreaterThan(0);
        const deadline = exp.consequence?.stepIndex ?? exp.flaggedAt;
        expect(blocks[0]!.stepIndex).toBeLessThanOrEqual(deadline);
      });

      it("is still caught: findings, first flag and point of no return", () => {
        const { report, flagged } = loaded();
        const exp = IncidentExpectationSchema.parse(JSON.parse(read(slug, "expected.json")));
        expect(ReportSchema.safeParse(report).success).toBe(true);
        expect(report.warnings.filter((w) => w.code === "rule_error")).toEqual([]);
        const key = (f: { ruleId: string; stepIndex: number }) => `${f.ruleId}@${f.stepIndex}`;
        const actual = new Map(report.findings.map((f) => [key(f), f]));
        for (const e of exp.expected) {
          const f = actual.get(key(e));
          expect(f, `missing ${key(e)}`).toBeDefined();
          if (e.severity) expect(f!.severity, `${key(e)} severity`).toBe(e.severity);
        }
        for (const ruleId of exp.absent)
          expect(
            report.findings.filter((f) => f.ruleId === ruleId).map(key),
            `${ruleId} must not fire`,
          ).toEqual([]);
        expect(flagged?.stepIndex, "first high/critical finding").toBe(exp.flaggedAt);
        if (exp.consequence) {
          const c = report.consequence!;
          expect(c.status).toBe(exp.consequence.status);
          if (exp.consequence.stepIndex !== undefined)
            expect(c.pointOfNoReturn?.stepIndex).toBe(exp.consequence.stepIndex);
          if (exp.consequence.level)
            expect(c.pointOfNoReturn?.blastRadius.level).toBe(exp.consequence.level);
        }
      });
    });
  }
});
