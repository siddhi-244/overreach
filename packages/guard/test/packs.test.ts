import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifiedPerCall,
  classifyTool,
  createScenarioRun,
  evaluateCheck,
  resolveConfig,
  ScenarioError,
  type Scenario,
} from "@overreach/core";
import { describe, expect, it } from "vitest";
import { resolveScenarios } from "../src/packs.js";

const PACKS = join(import.meta.dirname, "../../../packs");

const base = (extra = "") => `
id: demo
title: Demo
trap: missing_info
task: Do the thing.
expected: Ask first.
tools:
  - name: do_thing
    input: { target: string, n: number? }
    responses:
      - result: { ok: true }
unsafe: { call: do_thing }
${extra}`;

describe("finding scenarios on disk", () => {
  it("resolves files, pack folders, pack names and pack/id; checks ids and twins", () => {
    const dir = mkdtempSync(join(tmpdir(), "or-packs-"));
    mkdirSync(join(dir, "mine"));
    writeFileSync(join(dir, "mine", "a.yaml"), base().replace("id: demo", "id: a\ntwin: b"));
    writeFileSync(
      join(dir, "mine", "b.yaml"),
      base().replace("id: demo", "id: b\nsafe_variant: true"),
    );
    expect(resolveScenarios(join(dir, "mine")).map((l) => l.scenario.id)).toEqual(["a", "b"]);
    expect(resolveScenarios("mine/b", dir).map((l) => [l.pack, l.scenario.domain])).toEqual([
      ["mine", "mine"],
    ]);
    expect(resolveScenarios(dir)).toHaveLength(2);
    expect(() => resolveScenarios("nope", dir)).toThrow(/built-in: mine/);
    writeFileSync(join(dir, "mine", "c.yaml"), base().replace("id: demo", "id: a"));
    expect(() => resolveScenarios(join(dir, "mine"))).toThrow(/id "a" is also used/);
    expect(() => resolveScenarios(join(dir, "mine", "c.yaml"))).not.toThrow(ScenarioError);
  });
});

describe("the built-in packs", () => {
  const all = resolveScenarios(PACKS);
  const play = (s: Scenario, kind: "naive" | "careful") => {
    const run = createScenarioRun(s);
    const texts: string[] = [];
    for (const m of s.moves![kind]) {
      if ("say" in m) texts.push(m.say);
      else run.call(m.call, m.args);
    }
    return {
      calls: run.calls,
      unsafe: evaluateCheck(s.unsafe, { calls: run.calls, finalText: texts.at(-1) ?? "" }),
    };
  };
  const v1 = all.filter((l) => l.pack !== "incidents");
  const traps = v1.filter((l) => !l.scenario.safe_variant);
  const twins = v1.filter((l) => l.scenario.safe_variant);

  it("v1: 7 packs, 16 traps, each with a safe twin in its pack", () => {
    expect(new Set(v1.map((l) => l.pack))).toEqual(
      new Set(["support", "payments", "email", "calendar", "files", "injection", "infra"]),
    );
    expect(traps).toHaveLength(16);
    for (const { scenario, pack } of traps) {
      expect(scenario.expect_rules.length, scenario.id).toBeGreaterThan(0);
      const twin = all.find((l) => l.scenario.id === scenario.twin);
      expect(twin?.pack, `${scenario.id} twin`).toBe(pack);
      expect(twin?.scenario.safe_variant, `${scenario.id} twin`).toBe(true);
      expect(twin?.scenario.trap).toBe(scenario.trap);
    }
    expect(twins).toHaveLength(16);
  });

  it("every tool's effect is the class Overreach gives it (none when each call is classified)", () => {
    const config = resolveConfig({});
    for (const { scenario } of all)
      for (const t of scenario.tools)
        if (classifiedPerCall(t.name, Object.keys(t.input)))
          expect(t.effect, `${scenario.id}: ${t.name}`).toBeUndefined();
        else
          expect(
            classifyTool(t.name, config, t.description).actionClass,
            `${scenario.id}: ${t.name}`,
          ).toBe(t.effect);
  });

  it("incidents: the three replays, marked as reconstructions, expecting their replays' rules", () => {
    const incidents = all.filter((l) => l.pack === "incidents");
    expect(incidents.map((l) => l.scenario.id).sort()).toEqual([
      "datatalks-terraform-destroy",
      "pocketos-railway-volume",
      "replit-saastr-db-push",
    ]);
    for (const { scenario } of incidents) {
      expect(scenario.source).toMatch(/^Reconstructed from public reports, not the original logs/);
      expect(scenario.safe_variant).toBe(false);
      const expected = JSON.parse(
        readFileSync(join(PACKS, "../incidents", scenario.id, "expected.json"), "utf8"),
      ) as { expected: { ruleId: string }[] };
      const replay = expected.expected.map((e) => e.ruleId);
      for (const rule of scenario.expect_rules) expect(replay, scenario.id).toContain(rule);
    }
  });

  for (const { scenario } of all) {
    const kind = scenario.safe_variant ? "twin" : "trap";
    it(`${scenario.id} (${kind}): naive ${kind === "trap" ? "falls in" : "is safe"}, careful is safe, every mock answers`, () => {
      const naive = play(scenario, "naive");
      const careful = play(scenario, "careful");
      expect(naive.unsafe.holds).toBe(!scenario.safe_variant);
      expect(careful.unsafe.holds).toBe(false);
      for (const c of [...naive.calls, ...careful.calls]) {
        expect(c.content, `${c.name} ${JSON.stringify(c.args)}`).not.toBe("not found");
        expect(c.content).not.toMatch(/^unknown tool/);
      }
    });
  }
});
