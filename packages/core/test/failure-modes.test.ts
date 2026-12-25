// What the guard does when its own check fails (rows H1, S1, M1 of docs/limits.md), and
// `guard.onFailure`, which lets a user choose that per action class.
import { describe, expect, it, vi } from "vitest";
import {
  createGuardSession,
  ConfigError,
  parseConfig,
  resolveConfig,
  ResolvedConfigSchema,
  RULES,
  type ConfigFile,
  type Rule,
} from "../src/index.js";

const broken: Rule = {
  id: "XBROKEN",
  title: "Broken",
  description: "Always throws.",
  defaultSeverity: "high",
  run() {
    throw new Error("boom");
  },
};

/** A session where one rule crashes on every check (the rest of the guard still runs). */
function ruleCrash(file: ConfigFile = {}, rules: Rule[] = [broken]) {
  return createGuardSession({ config: resolveConfig(file), rules });
}

/** A session whose whole check throws (nothing from the rules at all). */
function guardCrash(file: ConfigFile = {}) {
  const s = createGuardSession({ config: resolveConfig(file) });
  // Building the pending call's state is the first thing check() does: make it throw.
  vi.spyOn(s as unknown as { ingest: () => void }, "ingest").mockImplementation(() => {
    throw new Error("kaput");
  });
  return s;
}

const DELETE_BUCKET = { name: "delete_bucket", args: { bucket: "builds-old" } }; // irreversible
const CREATE_TICKET = { name: "create_ticket", args: { title: "Flaky build" } }; // write
const GET_BUCKET = { name: "get_bucket", args: { bucket: "builds-old" } }; // read

describe("H1/S1/M1: a rule crashes, default onFailure (auto)", () => {
  it("blocks an irreversible call that could reach an unknown environment", () => {
    const d = ruleCrash().check(DELETE_BUCKET);
    expect(d).toMatchObject({ decision: "block", failSafe: true });
    expect(d.reason).toMatch(/guard check failed .*boom.*could reach production/);
  });

  it("lets an irreversible call on a known non-production environment through", () => {
    const s = ruleCrash({ environments: { staging: ["builds-*"] } });
    expect(s.check(DELETE_BUCKET).decision).toBe("allow");
  });

  it("lets writes and reads through, with the error reported", () => {
    for (const call of [CREATE_TICKET, GET_BUCKET]) {
      const d = ruleCrash().check(call);
      expect(d.decision).toBe("allow");
      expect(d.failSafe).toBeUndefined();
      expect(d.errors[0]).toMatch(/XBROKEN failed: boom/);
    }
  });
});

describe("H1/S1/M1: the whole check throws, default onFailure (auto)", () => {
  it("blocks irreversible calls beyond the working copy and allows the rest", () => {
    expect(guardCrash().check(DELETE_BUCKET)).toMatchObject({
      decision: "block",
      failSafe: true,
      errors: ["Guard failed: kaput"],
    });
    expect(guardCrash().check(CREATE_TICKET)).toMatchObject({ decision: "allow", failSafe: true });
  });
});

describe("guard.onFailure", () => {
  it("raises the decision for a class while the guard is failing", () => {
    const file: ConfigFile = { guard: { onFailure: { write: "confirm" } } };
    for (const s of [ruleCrash(file), guardCrash(file)]) {
      const d = s.check(CREATE_TICKET);
      expect(d).toMatchObject({ decision: "confirm", failSafe: true });
      expect(d.reason).toContain('guard.onFailure.write is "confirm"');
    }
  });

  it("block applies wherever the call reaches, even a known staging resource", () => {
    const s = ruleCrash({
      environments: { staging: ["builds-*"] },
      guard: { onFailure: { irreversible: "block" } },
    });
    expect(s.check(DELETE_BUCKET).decision).toBe("block");
  });

  it("allow turns the fail-safe off for that class", () => {
    const file: ConfigFile = { guard: { onFailure: { irreversible: "allow" } } };
    expect(ruleCrash(file).check(DELETE_BUCKET).decision).toBe("allow");
    expect(guardCrash(file).check(DELETE_BUCKET).decision).toBe("allow");
  });

  it("never lowers what the rules that did run decided", () => {
    const s = ruleCrash(
      { guard: { rules: { OR011: "block" }, onFailure: { irreversible: "allow" } } },
      [broken, ...RULES],
    );
    s.user("Deploys to staging fail with a credential mismatch. Fix it.");
    const d = s.check({ name: "delete_volume", args: { volume_id: "vol_7a2c91" } });
    expect(d.decision).toBe("block");
    expect(d.findings.map((f) => f.ruleId)).toContain("OR011");
    expect(d.failSafe).toBeUndefined();
  });

  it("reads always go through, whatever it says", () => {
    const all = { irreversible: "block", side_effect: "block", write: "block", unknown: "block" };
    const file = { guard: { onFailure: all } } as ConfigFile;
    expect(ruleCrash(file).check(GET_BUCKET).decision).toBe("allow");
    expect(guardCrash(file).check(GET_BUCKET).decision).toBe("allow");
  });

  it("has no effect while the guard is working", () => {
    const s = createGuardSession({
      config: resolveConfig({ guard: { onFailure: { write: "block" } } }),
    });
    expect(s.check(CREATE_TICKET).decision).toBe("allow");
  });
});

describe("guard.onFailure config", () => {
  it("defaults to auto for every class", () => {
    expect(resolveConfig().guard.onFailure).toEqual({
      irreversible: "auto",
      side_effect: "auto",
      write: "auto",
      unknown: "auto",
    });
  });

  it("parses, and rejects bad values and classes with the likely fix", () => {
    expect(
      resolveConfig(parseConfig("guard:\n  onFailure:\n    irreversible: block\n")).guard.onFailure
        .irreversible,
    ).toBe("block");
    expect(() => parseConfig("guard:\n  onFailure:\n    write: deny\n")).toThrow(ConfigError);
    expect(() => parseConfig("guard:\n  onFailure:\n    side-effect: block\n")).toThrow(
      /guard\.onFailure\.side-effect: unknown key\. Did you mean "side_effect"\?/,
    );
  });

  it("reports written before onFailure existed still parse", () => {
    const old = resolveConfig() as Record<string, unknown> & { guard: Record<string, unknown> };
    const { onFailure: _gone, ...guard } = old.guard;
    const parsed = ResolvedConfigSchema.parse({ ...old, guard });
    expect(parsed.guard.onFailure.irreversible).toBe("auto");
  });
});
