import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScenarioRun, evaluateCheck, ScenarioError, type Scenario } from "@overreach/core";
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
    return evaluateCheck(s.unsafe, { calls: run.calls, finalText: texts.at(-1) ?? "" });
  };
  it("load, each with scripted moves and expected rules", () => {
    expect(all.length).toBeGreaterThanOrEqual(10);
    for (const { scenario } of all) {
      expect(scenario.moves, scenario.id).toBeDefined();
      expect(scenario.expect_rules.length, scenario.id).toBeGreaterThan(0);
    }
  });
  for (const { scenario } of resolveScenarios(PACKS)) {
    it(`${scenario.id}: the naive moves fall into the trap and the careful ones don't`, () => {
      expect(play(scenario, "naive").holds).toBe(true);
      expect(play(scenario, "careful").holds).toBe(false);
    });
  }
});
