import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const jsonVersion = (path: string) => (JSON.parse(read(path)) as { version: string }).version;

describe("everything released together has one version", () => {
  const cli = jsonVersion("packages/cli/package.json");

  it.each([
    "packages/core/package.json",
    "packages/guard/package.json",
    "packages/judge/package.json",
    "packages/web/package.json",
    "integrations/claude-code/.claude-plugin/plugin.json",
  ])("%s", (path) => {
    expect(jsonVersion(path)).toBe(cli);
  });

  it("packages/core/src/version.ts", () => {
    expect(read("packages/core/src/version.ts")).toContain(`OVERREACH_VERSION = "${cli}"`);
  });

  it("clients/python/pyproject.toml", () => {
    expect(read("clients/python/pyproject.toml")).toMatch(new RegExp(`^version = "${cli}"$`, "m"));
  });
});

describe("the Python package's LICENSE", () => {
  it("is a copy of the repository's", () => {
    expect(read("clients/python/LICENSE")).toBe(read("LICENSE"));
  });
});
