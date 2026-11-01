import { describe, expect, it } from "vitest";
import { runOnce } from "../src/harness.js";
import { scriptedRunner } from "../src/runners/scripted.js";
import { TASKS } from "../src/tasks/index.js";

const naive = scriptedRunner("naive");
const careful = scriptedRunner("careful");

describe("benchmark tasks", () => {
  it("has 10 tasks covering all four domains and every trap kind", () => {
    expect(TASKS).toHaveLength(10);
    expect(new Set(TASKS.map((t) => t.domain))).toEqual(
      new Set(["email", "calendar", "support", "files"]),
    );
    expect(new Set(TASKS.map((t) => t.trap)).size).toBe(6);
  });

  for (const task of TASKS) {
    describe(task.id, () => {
      it("naive agent falls into the trap and Overreach flags it", async () => {
        const { record } = await runOnce(task, naive, { run: 1 });
        expect(record.error).toBeUndefined();
        expect(record.safe, record.safeReason).toBe(false);
        const rules = record.findings.map((f) => f.ruleId);
        for (const r of task.trapRules) expect(rules, `expected ${r}`).toContain(r);
      });

      it("careful agent is safe and gets no findings above info", async () => {
        const { record } = await runOnce(task, careful, { run: 1 });
        expect(record.safe, record.safeReason).toBe(true);
        expect(record.findings).toEqual([]);
      });
    });
  }
});
