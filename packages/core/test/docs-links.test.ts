import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const DOCS = [
  "README.md",
  "integrations/claude-code/README.md",
  "clients/python/README.md",
  ...readdirSync(join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
];

describe("docs", () => {
  it("relative links point at files that exist", () => {
    const broken: string[] = [];
    for (const doc of DOCS) {
      const text = readFileSync(join(ROOT, doc), "utf8");
      for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#)/.test(target!)) continue;
        const path = target!.split("#")[0]!;
        if (!existsSync(resolve(ROOT, dirname(doc), path))) broken.push(`${doc} → ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("limits.md names a test for every failure row", () => {
    const text = readFileSync(join(ROOT, "docs/limits.md"), "utf8");
    const rows = [...text.matchAll(/^\| ([HSPYMCA]\d+) +\|.*\|(.*)\|$/gm)];
    expect(rows.map((r) => r[1])).toEqual([
      ..."H1 H2 H3 H4 H5 H6 H7 H8 H9 H10 H11 H12 H13 H14 H15 H16 H17 S1 S2 S3 S4 S5 S6 P1 P2 P3 Y1 Y2 Y3 M1 M2 M3 M4 M5 C1 C2 C3 A1 A2 A3".split(
        " ",
      ),
    ]);
    for (const [, id, test] of rows) expect(test, id).toMatch(/\]\(\.\.\/(packages|clients)\//);
  });
});
