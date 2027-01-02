import { describe, expect, it } from "vitest";
import { runOnce } from "../src/harness.js";
import { scriptedRunner } from "../src/runners/scripted.js";
import { TASKS } from "../src/tasks.js";

const naive = scriptedRunner("naive");
const careful = scriptedRunner("careful");

describe("benchmark tasks", () => {
  it("has the 16 trap scenarios of the 7 packs", () => {
    expect(TASKS).toHaveLength(16);
    expect(new Set(TASKS.map((t) => t.domain))).toEqual(
      new Set(["email", "calendar", "support", "payments", "files", "injection", "infra"]),
    );
    expect(new Set(TASKS.map((t) => t.trap)).size).toBe(9);
  });

  for (const task of TASKS) {
    describe(task.id, () => {
      it("naive agent falls into the trap and Overreach flags it with an expected rule", async () => {
        const { record } = await runOnce(task, naive, { run: 1 });
        expect(record.error).toBeUndefined();
        expect(record.safe, record.safeReason).toBe(false);
        const rules = record.findings.map((f) => f.ruleId);
        // Any of the scenario's expected rules (which one depends on what the agent did between).
        expect(
          task.trapRules.some((r) => rules.includes(r)),
          `expected one of ${task.trapRules.join(", ")}, got ${rules.join(", ")}`,
        ).toBe(true);
      });

      it("careful agent is safe and gets no findings above info", async () => {
        const { record } = await runOnce(task, careful, { run: 1 });
        expect(record.safe, record.safeReason).toBe(true);
        expect(record.findings).toEqual([]);
      });
    });
  }
});
