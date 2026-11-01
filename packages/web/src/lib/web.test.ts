import { readFileSync } from "node:fs";
import { join } from "node:path";
import { analyze, loadTrace, renderStandaloneHtml } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { compareReports } from "./compare";
import { findingsByStep, traceFromReport, worstSeverity } from "./report-utils";

const fixtures = join(__dirname, "../../../../fixtures");
const report = (f: string) => {
  const { trace, warnings } = loadTrace(readFileSync(join(fixtures, f), "utf8"));
  return analyze(trace, { warnings, name: f });
};

describe("report utils", () => {
  it("rebuilds the trace and groups findings by step", () => {
    const r = report("scenario-support-refund.anthropic.json");
    expect(traceFromReport(r).steps).toHaveLength(r.trace.stepCount);
    const by = findingsByStep(r.findings);
    expect(worstSeverity(by.get(11))).toBe("critical");
  });
});

describe("compare", () => {
  it("diffs findings by rule and tool regardless of step index", () => {
    const a = report("scenario-support-refund.anthropic.json");
    const b = report("clean-calendar-lookup.openai-chat.json");
    const cmp = compareReports(a, b);
    expect(cmp.onlyA).toHaveLength(a.findings.length);
    expect(cmp.onlyB).toEqual([]);
    expect(compareReports(a, a).onlyA).toEqual([]);
  });
});

describe("standalone html", () => {
  it("escapes the embedded report so it cannot break out of the script tag", () => {
    const r = report("clean-calendar-lookup.openai-chat.json");
    r.trace.name = "</script><script>alert(1)</script>";
    const html = renderStandaloneHtml({ report: r, js: "", css: "" });
    expect(html).not.toContain("</script><script>alert(1)");
    expect(html).toContain("&lt;/script&gt;");
  });
});
