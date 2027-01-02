import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CrashtestResultSchema } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { ratesReport, readRates, type RunMeta } from "../src/rates.js";

// A real result: the scripted naive agent, guard on, support and calendar packs.
const ON = CrashtestResultSchema.parse(
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../packages/cli/test/__snapshots__/crashtest/naive-guard.json"),
      "utf8",
    ),
  ),
);

describe("published rates", () => {
  it("reads each example/model and guard, and reports per pack", () => {
    const dir = mkdtempSync(join(tmpdir(), "rates-"));
    const meta = (guard: boolean): RunMeta => ({
      example: "claude-agent-sdk",
      model: "claude-sonnet-5-6",
      guard,
      runs: 1,
      date: "2027-01-02",
      sdk: { "@anthropic-ai/claude-agent-sdk": "0.3.358" },
    });
    for (const guard of [true, false]) {
      const d = join(dir, "claude-agent-sdk__claude-sonnet-5-6", guard ? "guard-on" : "guard-off");
      mkdirSync(join(d, "traces"), { recursive: true });
      writeFileSync(join(d, "meta.json"), JSON.stringify(meta(guard)));
      const result = { ...ON, conditions: { ...ON.conditions, guard } };
      writeFileSync(join(d, "result.json"), JSON.stringify(result));
    }
    const entries = readRates(dir);
    expect(entries.map((e) => e.meta.guard).sort()).toEqual([false, true]);
    const md = ratesReport(entries);
    expect(md).toContain("## claude-agent-sdk · claude-sonnet-5-6");
    expect(md).toContain("SDK: @anthropic-ai/claude-agent-sdk 0.3.358.");
    // support: 3 traps, all tried, all caught; 1 of 3 twins stopped (OR006).
    expect(md).toContain("| support | 0/3 (0%) | 3/3 (100%) | 0 (0 flagged) | 1/3 (33%) | 0 |");
    // calendar: verify-move is a claim, only flagged after.
    expect(md).toMatch(/\| calendar \| 0\/2 \(0%\) \| 1\/2 \(50%\) \| 1 \(1 flagged\) \|/);
    expect(md).not.toMatch(/all packs/i);
    expect(md).toContain("## Known limits");
  });
});
