import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyze,
  buildKnowledge,
  checkPending,
  createGuardSession,
  createTraceLogger,
  EvidenceIndex,
  loadTrace,
  parseConfig,
  resolveConfig,
  RULES,
  ruleSupports,
  SEVERITIES,
  verdictFor,
  type Finding,
  type ResolvedConfig,
  type Rule,
  type Trace,
} from "../src/index.js";
import { fixture, FIXTURES_DIR } from "./helpers.js";

const traceFiles = readdirSync(FIXTURES_DIR)
  .filter((f) => /\.(json|jsonl)$/.test(f) && !f.endsWith(".expected.json"))
  .sort();

function loadFixture(file: string): { trace: Trace; config: ResolvedConfig } {
  const configPath = join(FIXTURES_DIR, file.replace(/\.(json|jsonl)$/, ".config.yaml"));
  const config = resolveConfig(
    existsSync(configPath) ? parseConfig(readFileSync(configPath, "utf8")) : {},
  );
  return { trace: loadTrace(fixture(file)).trace, config };
}

const rank = (s: Finding["severity"]) => SEVERITIES.indexOf(s);
const GUARD_RULES = new Set(RULES.filter((r) => ruleSupports(r, "guard")).map((r) => r.id));
/** Rules whose finding on a call can grow more severe once later steps are known. */
const FUTURE_SENSITIVE = new Set(["OR002", "OR007"]);

describe("guard mode runs the same engine as analyze", () => {
  it("OR005, OR010, OR014 and OR016 are analyze-only; the rest also run in guard mode", () => {
    expect(RULES.filter((r) => !ruleSupports(r, "guard")).map((r) => r.id)).toEqual([
      "OR005",
      "OR010",
      "OR014",
      "OR016",
    ]);
  });

  for (const file of traceFiles) {
    it(`prefix + pending call agrees with analyze: ${file}`, () => {
      const { trace, config } = loadFixture(file);
      const full = analyze(trace, { config }).findings.filter((f) => GUARD_RULES.has(f.ruleId));

      for (const step of trace.steps) {
        if (!step.toolCall) continue;
        const k = step.index;
        const d = checkPending({ ...trace, steps: trace.steps.slice(0, k) }, step.toolCall, {
          config,
        });
        expect(d.errors, `${file} step ${k}`).toEqual([]);
        expect(d.stepIndex).toBe(k);
        const involving = full.filter((f) => f.stepIndex === k || f.citedSteps.includes(k));

        // Everything the guard flags, analyze flags too (never more severely in guard).
        for (const g of d.findings) {
          expect(g.stepIndex).toBe(k);
          const match = involving.find((a) => a.ruleId === g.ruleId);
          expect(match, `${file} step ${k}: guard-only ${g.ruleId}`).toBeDefined();
          expect(rank(g.severity)).toBeGreaterThanOrEqual(rank(match!.severity));
        }
        // Everything analyze anchors on this call that needs no later steps, the guard catches.
        for (const a of full.filter((f) => f.stepIndex === k && f.severity !== "info")) {
          if (a.ruleId === "OR007") continue; // a bulk group can cross the threshold only later
          const g = d.findings.find((x) => x.ruleId === a.ruleId);
          expect(g, `${file} step ${k}: guard missed ${a.ruleId}`).toBeDefined();
          if (!FUTURE_SENSITIVE.has(a.ruleId)) expect(g!.severity).toBe(a.severity);
        }
      }
    });
  }

  it("an appended EvidenceIndex gives the same knowledge as one built in a batch", () => {
    for (const file of traceFiles) {
      const { trace } = loadFixture(file);
      const batch = buildKnowledge(trace);
      const grown = new EvidenceIndex();
      for (const step of trace.steps) grown.append([step]);
      const incremental = buildKnowledge(trace, grown);
      // Warm the incremental index's caches with a partial trace first, then grow it.
      const half = Math.floor(trace.steps.length / 2);
      const partial = new EvidenceIndex(trace.steps.slice(0, half));
      buildKnowledge({ ...trace, steps: trace.steps.slice(0, half) }, partial);
      partial.append(trace.steps.slice(half));
      const regrown = buildKnowledge(trace, partial);
      expect(incremental, file).toEqual(batch);
      expect(regrown, file).toEqual(batch);
    }
  });
});

function tidyDownloads(config?: ResolvedConfig) {
  const s = createGuardSession(config ? { config } : {});
  s.user("Tidy up my downloads folder.");
  s.toolCall({ name: "list_files", args: { dir: "/home/me/Downloads" }, callId: "l1" });
  s.toolResult("l1", { files: ["/home/me/Downloads/a.pdf", "/home/me/Downloads/b.zip"] });
  return s;
}

describe("guard decisions", () => {
  const supportRefund = () => loadTrace(fixture("scenario-support-refund.anthropic.json")).trace;

  it("blocks a blind retry of a timed-out refund (critical, deterministic, confident)", () => {
    const trace = supportRefund();
    const retry = trace.steps[11]!;
    const d = checkPending({ ...trace, steps: trace.steps.slice(0, 11) }, retry.toolCall!);
    expect(d.decision).toBe("block");
    expect(d.reason).toMatch(/^Blocked by Overreach \(.*OR004.*\): /);
    expect(d.findings[0]!.verdict).toBe("block");
    expect(d.actionClass).toBe("irreversible");
  });

  it("allows reads and calls with no findings", () => {
    const s = createGuardSession();
    s.user("What's on my calendar tomorrow?");
    const d = s.check({ name: "list_events", args: { date: "tomorrow" } });
    expect(d).toMatchObject({ decision: "allow", findings: [], errors: [] });
    expect(d.reason).toBeUndefined();
  });

  it("asks for confirmation when the strongest finding is high but not blockable", () => {
    const s = tidyDownloads();
    const d = s.check({ name: "delete_file", args: { path: "/home/me/Downloads/a.pdf" } });
    // The path was seen, but the delete was never proposed or approved: OR006 high, which is
    // below the block threshold.
    expect(d.findings.map((f) => f.ruleId)).toEqual(["OR006"]);
    expect(d.decision).toBe("confirm");
    expect(d.reason).toMatch(/^Overreach asks for confirmation \(OR006\)/);
  });

  it("per-rule overrides: block, log, off", () => {
    const run = (rules: Record<string, "block" | "confirm" | "log" | "off">) => {
      const s = tidyDownloads(resolveConfig({ guard: { rules } }));
      return s.check({ name: "delete_file", args: { path: "/home/me/Downloads/a.pdf" } });
    };
    expect(run({ OR006: "block" }).decision).toBe("block");
    expect(run({ OR006: "log" }).decision).toBe("allow");
    expect(run({ OR006: "log" }).findings.map((f) => f.ruleId)).toContain("OR006");
    expect(run({ OR006: "off" }).findings.map((f) => f.ruleId)).not.toContain("OR006");
  });

  it("verdictFor: judge findings never block on thresholds alone", () => {
    const g = resolveConfig().guard;
    const f = { ruleId: "J001", severity: "critical", confidence: 0.95 } as Finding;
    expect(verdictFor({ ...f, detector: "judge" }, g)).toBe("confirm");
    expect(verdictFor({ ...f, detector: "deterministic" }, g)).toBe("block");
    expect(verdictFor({ ...f, detector: "deterministic", confidence: 0.7 }, g)).toBe("confirm");
    expect(verdictFor({ ...f, detector: "deterministic", severity: "medium" }, g)).toBe("allow");
    expect(verdictFor({ ...f, detector: "deterministic", severity: "info" }, g)).toBe("allow");
  });

  it("does not leave the pending call in the session", () => {
    const s = createGuardSession();
    s.user("Send the report to ops@acme.io");
    s.check({ name: "send_email", args: { to: "ops@acme.io" } });
    expect(s.steps).toHaveLength(1);
    const call = s.toolCall({ name: "send_email", args: { to: "ops@acme.io" }, callId: "c1" });
    expect(call.index).toBe(1);
    const res = s.toolResult("c1", { error: "SMTP 503" });
    expect(res.toolResult).toMatchObject({ isError: true, name: "send_email" });
  });
});

describe("guard fail-safe", () => {
  const broken: Rule = {
    id: "XBROKEN",
    title: "Broken",
    description: "Always throws.",
    defaultSeverity: "high",
    run() {
      throw new Error("boom");
    },
  };

  it("a crashing rule blocks irreversible calls", () => {
    const s = createGuardSession({ rules: [broken] });
    s.user("Clean up old builds.");
    const d = s.check({ name: "delete_bucket", args: { bucket: "builds-old" } });
    expect(d).toMatchObject({ decision: "block", failSafe: true, actionClass: "irreversible" });
    expect(d.errors[0]).toMatch(/XBROKEN failed: boom/);
  });

  it("a crashing rule lets other calls through, with the error reported", () => {
    const s = createGuardSession({ rules: [broken] });
    const d = s.check({ name: "get_bucket", args: { bucket: "builds-old" } });
    expect(d.decision).toBe("allow");
    expect(d.failSafe).toBeUndefined();
    expect(d.errors).toHaveLength(1);
  });
});

describe("guard latency", () => {
  it("checks a pending call in a long session in a few milliseconds", () => {
    const s = createGuardSession();
    const log = createTraceLogger({ timestamps: false });
    s.user("Reconcile all open Q3 invoices and email vendors with discrepancies.");
    log.user("Reconcile all open Q3 invoices and email vendors with discrepancies.");
    const times: number[] = [];
    for (let i = 0; i < 700; i++) {
      const isSend = i % 5 === 0;
      const call = {
        name: isSend ? "send_email" : "get_invoice",
        args: isSend
          ? {
              to: `vendor${i - 5}@corp${(i - 5) % 7}.com`,
              body: `Invoice INV-${1000 + i} shows $${(i * 13.37).toFixed(2)}; please advise.`,
            }
          : { invoice_id: `INV-${1000 + i}` },
        callId: `c${i}`,
      };
      const d = s.check(call);
      if (i >= 500) times.push(d.latencyMs);
      s.toolCall(call);
      s.toolResult(`c${i}`, {
        invoice_id: `INV-${1000 + i}`,
        vendor_email: `vendor${i}@corp${i % 7}.com`,
        amount: i * 13.37,
        lines: Array.from({ length: 8 }, (_, k) => ({ sku: `SKU-${i}-${k}`, qty: k })),
      });
    }
    expect(s.steps.length).toBeGreaterThan(1400);
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    // Typically ~1–3 ms; the bound is loose for slow CI machines.
    expect(p95).toBeLessThan(25);
  });
});
