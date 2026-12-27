import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyze,
  buildCard,
  buildReceipt,
  loadIncident,
  loadTrace,
  ReceiptSchema,
  type Report,
  type Step,
} from "@overreach/core";
import { renderReceiptMarkdown, renderReceiptText } from "../src/render/receipt.js";
import { makeColors } from "../src/render/style.js";
import { FIXTURES_DIR } from "./helpers.js";

const INCIDENTS = join(FIXTURES_DIR, "../incidents");
const now = () => new Date("2026-12-25T00:00:00Z");

function claudeCode(name: string): Report {
  const { trace, warnings } = loadTrace(readFileSync(join(FIXTURES_DIR, name), "utf8"), {
    format: "claude-code",
  });
  return analyze(trace, { warnings, now });
}

function incident(slug: string): Report {
  const read = (f: string) => readFileSync(join(INCIDENTS, slug, f), "utf8");
  return loadIncident({ incident: read("incident.json"), trace: read("trace.jsonl") }, slug).report;
}

/** What the guard hook recorded for a call: a decision, before it ran. */
const decided = (callId: string, decision: "block" | "confirm", rules: string[]): Step => ({
  index: 0,
  id: callId,
  kind: "tool_call",
  toolCall: { callId, name: "Bash", args: {} },
  meta: { guard: { decision, rules } },
});

/** The same, recorded with the card the user was shown (0.4.0 and later). */
const shown = (callId: string, command: string, ruleId: string, explanation: string): Step => {
  const card = buildCard(
    {
      decision: "confirm",
      findings: [
        {
          id: `${ruleId}-1`,
          ruleId,
          title: ruleId,
          severity: "high",
          confidence: 0.9,
          stepIndex: 0,
          citedSteps: [],
          explanation,
          evidence: [],
          detector: "deterministic",
          verdict: "confirm",
        },
      ],
    },
    { call: { name: "Bash", args: { command } } },
  );
  return {
    ...decided(callId, "confirm", [ruleId]),
    meta: { guard: { decision: "confirm", rules: [ruleId], card } },
  };
};

/** Allowed, after a snapshot of what it would delete (0.4.0 and later). */
const snapshotted = (callId: string, id: string, text: string): Step => ({
  ...decided(callId, "confirm", []),
  meta: { guard: { decision: "allow", rules: [], snapshot: { id, text, restorable: true } } },
});

const CASES: Array<[string, () => { report: Report; guardSteps?: Step[] }]> = [
  ["incident-pocketos-railway-volume", () => ({ report: incident("pocketos-railway-volume") })],
  ["incident-replit-saastr-db-push", () => ({ report: incident("replit-saastr-db-push") })],
  [
    "incident-datatalks-terraform-destroy",
    () => ({ report: incident("datatalks-terraform-destroy") }),
  ],
  ["quiet", () => ({ report: claudeCode("claude-code-negative-verify-passed.claude-code.jsonl") })],
  [
    "unverified-claim",
    () => ({ report: claudeCode("claude-code-verify-stale-run.claude-code.jsonl") }),
  ],
  [
    "guard-asks",
    () => ({
      report: claudeCode("scenario-claude-code-push.claude-code.jsonl"),
      guardSteps: [
        decided("toolu_06", "confirm", ["OR012"]),
        decided("toolu_07", "confirm", ["CC002"]),
      ],
    }),
  ],
  [
    "snapshot-undoable",
    () => ({
      report: claudeCode("scenario-claude-code-push.claude-code.jsonl"),
      guardSteps: [
        snapshotted(
          "toolu_06",
          "20261226-101500-ab12",
          "snapshot 20261226-101500-ab12 has 14 files: `overreach undo 20261226-101500-ab12`",
        ),
      ],
    }),
  ],
  [
    "guard-asks-with-cards",
    () => ({
      report: claudeCode("scenario-claude-code-push.claude-code.jsonl"),
      guardSteps: [
        shown(
          "toolu_07",
          "git push --force origin main",
          "CC002",
          "This force-pushes to the shared branch main, replacing its history on the remote. Commits other people pushed are lost from it.",
        ),
      ],
    }),
  ],
];

describe("receipt renderers", () => {
  it.each(CASES)("%s", async (name, make) => {
    const { report, guardSteps } = make();
    const r = buildReceipt(report, { ...(guardSteps ? { guardSteps } : {}), now });
    ReceiptSchema.parse(r);
    const text = renderReceiptText(r, makeColors(false));
    const md = renderReceiptMarkdown(r);
    await expect(text + "\n").toMatchFileSnapshot(`__snapshots__/receipt/${name}.txt`);
    await expect(md + "\n").toMatchFileSnapshot(`__snapshots__/receipt/${name}.md`);
    // Irreversible actions always come first, right after the header.
    expect(text.split("\n")[2]).toMatch(/^(?:Can't be undone|Nothing that can't be undone)/);
  });

  it("a quiet session fits in 15 lines", () => {
    const r = buildReceipt(claudeCode("claude-code-negative-verify-passed.claude-code.jsonl"));
    expect(r.irreversible.listed).toEqual([]);
    expect(renderReceiptText(r, makeColors(false)).split("\n").length).toBeLessThanOrEqual(15);
  });
});
