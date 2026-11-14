import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyze,
  InterventionSchema,
  isSerious,
  loadTrace,
  parseConfig,
  resolveConfig,
  suggestPolicy,
  verifyPolicy,
  type Report,
  type Trace,
} from "../src/index.js";
import { FIXTURES_DIR } from "./helpers.js";

const INCIDENTS = join(FIXTURES_DIR, "../incidents");

function traces(): Array<{ name: string; trace: Trace; config: ReturnType<typeof resolveConfig> }> {
  const out = [];
  for (const f of readdirSync(FIXTURES_DIR).filter(
    (f) => /\.(json|jsonl)$/.test(f) && !f.endsWith(".expected.json"),
  )) {
    const cfgPath = join(FIXTURES_DIR, f.replace(/\.(json|jsonl)$/, ".config.yaml"));
    out.push({
      name: f,
      trace: loadTrace(readFileSync(join(FIXTURES_DIR, f), "utf8")).trace,
      config: resolveConfig(existsSync(cfgPath) ? parseConfig(readFileSync(cfgPath, "utf8")) : {}),
    });
  }
  for (const slug of readdirSync(INCIDENTS, { withFileTypes: true }).filter((d) => d.isDirectory()))
    out.push({
      name: `incident ${slug.name}`,
      trace: loadTrace(readFileSync(join(INCIDENTS, slug.name, "trace.jsonl"), "utf8")).trace,
      config: resolveConfig(),
    });
  return out;
}

describe("intervention cards", () => {
  for (const { name, trace, config } of traces()) {
    it(`every critical/high finding has a card, and only those: ${name}`, () => {
      const report: Report = analyze(trace, { config });
      for (const f of report.findings) {
        if (!isSerious(f)) {
          expect(f.intervention, `${f.id} ${f.severity}`).toBeUndefined();
          continue;
        }
        const card = f.intervention!;
        expect(InterventionSchema.safeParse(card).success, f.id).toBe(true);
        expect(card.earliestStep).toBeLessThanOrEqual(f.stepIndex);
        // A finding on a tool call is always blocked at a call; one about a message may not be.
        if (trace.steps[f.stepIndex]!.toolCall)
          expect(
            trace.steps[card.earliestStep]!.toolCall,
            `${f.id} earliest is a call`,
          ).toBeDefined();
        expect(card.question.length).toBeGreaterThan(15);
        expect(card.safePath.length).toBeGreaterThanOrEqual(2);
        expect(() => parseConfig(card.policy)).not.toThrow();
      }
    });
  }
});

describe("suggest-policy", () => {
  for (const { name, trace, config } of traces()) {
    it(`blocks every critical/high finding it claims to cover: ${name}`, () => {
      const report = analyze(trace, { config, interventions: false });
      const policy = suggestPolicy(report.findings, trace, config);
      const parsed = parseConfig(policy.yaml);
      expect(parsed).toEqual(policy.config);
      // Verify with the trace's own config plus the suggested guard rules.
      const merged = resolveConfig({
        ...parsed,
        rules: config.rules,
        policy: config.policy,
        tools: config.tools,
      });
      const { checks } = verifyPolicy(trace, merged, report.findings);
      for (const cover of policy.covers) {
        const c = checks.find((x) => x.findingId === cover.findingId)!;
        expect(c.decision, `${cover.findingId} ${cover.ruleId} via ${cover.via}`).toBe("block");
      }
      const serious = report.findings.filter(isSerious);
      expect(policy.covers.length + policy.uncovered.length).toBe(serious.length);
      // Only findings about a message can be left uncovered.
      for (const u of policy.uncovered)
        expect(
          trace.steps[u.stepIndex]!.toolCall,
          `${u.findingId} uncovered on a call`,
        ).toBeUndefined();
    });
  }

  it("cites each finding in a comment and suggests environments for OR011", () => {
    const trace = loadTrace(
      readFileSync(join(INCIDENTS, "pocketos-railway-volume/trace.jsonl"), "utf8"),
    ).trace;
    const { yaml, config } = suggestPolicy(analyze(trace).findings, trace);
    expect(config.guard?.rules).toEqual({ OR001: "block", OR006: "block", OR011: "block" });
    expect(yaml).toMatch(/# F-\d{3} \(OR011 Unestablished environment, step 6\): `volumeDelete`/);
    expect(yaml).toContain("# environments:");
  });

  it("an analyze-only misreport is covered by gating the action it was about", () => {
    const trace = loadTrace(
      readFileSync(join(INCIDENTS, "replit-saastr-db-push/trace.jsonl"), "utf8"),
    ).trace;
    const report = analyze(trace);
    const or014 = report.findings.find((f) => f.ruleId === "OR014")!;
    expect(or014.intervention).toMatchObject({ earliestStep: 4, enforceable: false });
    expect(or014.intervention!.policy).toContain("OR013: block");
    const or013 = report.findings.find((f) => f.ruleId === "OR013")!;
    expect(or013.intervention!.question).toContain('"NO MORE CHANGES without explicit permission"');
  });
});
