import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  codingRules,
  ConfigError,
  parseConfig,
  parseConfigLenient,
  resolveConfig,
  RULE_ID_VALUES,
  RULES,
} from "../src/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

/** The message of the ConfigError `fn` throws. */
function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected a ConfigError");
}

describe("strict config", () => {
  it("rejects a misspelled environment instead of silently dropping production", () => {
    const msg = errorOf(() => parseConfig('environments:\n  production: ["prod-*"]\n'));
    expect(msg).toContain('environments.production: unknown key. Did you mean "prod"?');
  });

  it("rejects a misspelled top-level section", () => {
    const msg = errorOf(() => parseConfig("gaurd:\n  block: { severity: high }\n"));
    expect(msg).toContain('gaurd: unknown key. Did you mean "guard"?');
  });

  it("checks nested keys, record entries and lists every problem at once", () => {
    const msg = errorOf(() =>
      parseConfig(
        [
          "guard:",
          "  block: { severty: high }",
          "rules:",
          "  OR010: { enable: false }",
          "judge:",
          "  modle: x",
          "policy:",
          "  bulkTreshold: 5",
        ].join("\n"),
      ),
    );
    expect(msg).toContain('guard.block.severty: unknown key. Did you mean "severity"?');
    expect(msg).toContain('rules.OR010.enable: unknown key. Did you mean "enabled"?');
    expect(msg).toContain('judge.modle: unknown key. Did you mean "model"?');
    expect(msg).toContain('policy.bulkTreshold: unknown key. Did you mean "bulkThreshold"?');
  });

  it("lists the allowed keys when nothing is close", () => {
    const msg = errorOf(() => parseConfig("environments:\n  canary: []\n"));
    expect(msg).toContain("environments.canary: unknown key. Allowed here: prod, staging, dev.");
  });

  it("knows the common names for environments", () => {
    for (const [alias, key] of [
      ["prd", "prod"],
      ["live", "prod"],
      ["stage", "staging"],
      ["development", "dev"],
    ])
      expect(errorOf(() => parseConfig(`environments:\n  ${alias}: []\n`))).toContain(
        `Did you mean "${key}"?`,
      );
  });

  it("rejects unknown rule IDs in rules and guard.rules, with the likely one", () => {
    const msg = errorOf(() =>
      parseConfig("rules:\n  or011: { enabled: false }\nguard:\n  rules:\n    OR11: block\n"),
    );
    expect(msg).toContain('rules.or011: unknown rule. Did you mean "OR011"?');
    expect(msg).toContain('guard.rules.OR11: unknown rule. Did you mean "OR011"?');
    expect(errorOf(() => parseConfig("guard:\n  rules:\n    XYZ: block\n"))).toContain(
      "guard.rules.XYZ: unknown rule. Run `overreach rules` to list them.",
    );
  });

  it("accepts every rule ID it knows, including coding and judge checks", () => {
    const rules = RULE_ID_VALUES.map((id) => `    ${id}: log`).join("\n");
    expect(() => parseConfig(`guard:\n  rules:\n${rules}\n`)).not.toThrow();
  });

  it("quotes keys that aren't plain words in the path", () => {
    expect(errorOf(() => parseConfig('tools:\n  "crm.delete_*": dangerous\n'))).toContain(
      'tools."crm.delete_*":',
    );
  });

  it("exposes the problems for tools like doctor", () => {
    try {
      parseConfig("gaurd: {}\nredact: maybe\n");
    } catch (err) {
      expect((err as ConfigError).problems).toEqual([
        expect.objectContaining({ path: ["redact"], unknown: false }),
        expect.objectContaining({ path: ["gaurd"], unknown: true }),
      ]);
      return;
    }
    throw new Error("expected a ConfigError");
  });
});

describe("lenient config (the Claude Code hook)", () => {
  it("drops only the unknown entries and keeps the rest", () => {
    const { config, warnings } = parseConfigLenient(
      [
        "environments:",
        '  production: ["db-main-*"]',
        '  staging: ["db-staging-*"]',
        "guard:",
        "  rules:",
        "    CC002: off",
        "    OR11: block",
      ].join("\n"),
    );
    const resolved = resolveConfig(config);
    expect(resolved.environments.staging).toEqual(["db-staging-*"]);
    expect(resolved.guard.rules).toEqual({ CC002: "off" });
    expect(warnings).toEqual([
      'environments.production: unknown key. Did you mean "prod"?',
      'guard.rules.OR11: unknown rule. Did you mean "OR011"?',
    ]);
  });

  it("returns no warnings for a clean config", () => {
    expect(parseConfigLenient("redact: true\n")).toEqual({
      config: { redact: true },
      warnings: [],
    });
  });

  it("still fails on wrong values and bad YAML", () => {
    expect(() => parseConfigLenient("redact: maybe\nfoo: 1\n")).toThrow(ConfigError);
    expect(() => parseConfigLenient("tools: [unclosed")).toThrow(/YAML/);
  });
});

describe("rule IDs", () => {
  it("cover every rule and coding check there is", () => {
    const ids = [...RULES.map((r) => r.id), ...codingRules().map((r) => r.id)];
    const known: readonly string[] = RULE_ID_VALUES;
    for (const id of ids) expect(known).toContain(id);
    expect(known.filter((id) => !id.startsWith("J"))).toEqual(ids);
  });
});

describe("documented configs", () => {
  /** Fenced YAML blocks in the docs that are Overreach configs (they open with a config section). */
  function configBlocks(): { file: string; text: string }[] {
    const files = [
      join(ROOT, "README.md"),
      ...readdirSync(join(ROOT, "docs"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => join(ROOT, "docs", f)),
    ];
    const out: { file: string; text: string }[] = [];
    for (const file of files)
      for (const m of readFileSync(file, "utf8").matchAll(/```ya?ml\n([\s\S]*?)```/g))
        if (
          /^(?:tools|policy|rules|judge|redact|guard|environments|credentials|reversibility):/m.test(
            m[1]!,
          ) &&
          // GitHub workflows and crash-test scenarios (checked in crashtest.test.ts) aren't configs.
          !/^(?:on|jobs|name|id):/m.test(m[1]!)
        )
          out.push({ file, text: m[1]! });
    return out;
  }

  it("all parse under the strict schema", () => {
    const blocks = configBlocks();
    // README's configuration section and docs/claude-code.md's customization example, at least.
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const { file, text } of blocks)
      expect(() => parseConfig(text), `${file}:\n${text}`).not.toThrow();
  });
});
