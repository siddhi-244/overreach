import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

describe("explain-step", () => {
  it("prints sources and provenance for a tool call", async () => {
    const { code, stdout } = await cli([
      "explain-step",
      "scenario-support-refund.anthropic.json",
      "13",
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain("Tool: send_email   Class: side_effect (heuristic)");
    expect(stdout).toMatch(/to\s+email\s+sarah\.chen@gmail\.com\s+#4 exact/);
    expect(stdout).toContain("skipped: composed free text");
  });

  it("supports --json", async () => {
    const { stdout } = await cli([
      "explain-step",
      "scenario-support-refund.anthropic.json",
      "6",
      "--json",
    ]);
    const parsed = JSON.parse(stdout);
    expect(parsed.knowledge.extractedValues[0]).toMatchObject({
      path: "customer_id",
      status: "supported",
    });
  });

  it("reports bad input with exit code 2", async () => {
    expect((await cli(["explain-step", "nope.json", "1"])).stderr).toContain("File not found");
    const out = await cli(["explain-step", "scenario-support-refund.anthropic.json", "999"]);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("does not exist");
  });
});

describe("init", () => {
  it("writes a config prefilled from a trace and refuses to overwrite", async () => {
    const dir = tempDir();
    const trace = join(FIXTURES_DIR, "scenario-support-refund.anthropic.json");
    expect((await cli(["init", trace], dir)).code).toBe(0);
    const text = readFileSync(join(dir, "overreach.config.yaml"), "utf8");
    expect(text).toContain("refund_charge: irreversible");
    expect((await cli(["init"], dir)).code).toBe(2);
    expect((await cli(["init", "--force"], dir)).code).toBe(0);
  });
});
