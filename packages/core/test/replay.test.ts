import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkPending,
  createGuardSession,
  decisionChanges,
  loadTrace,
  parseConfig,
  replayGuard,
  resolveConfig,
  type ResolvedConfig,
  type Trace,
} from "../src/index.js";
import { FIXTURES_DIR } from "./helpers.js";

const INCIDENTS = join(dirname(fileURLToPath(import.meta.url)), "../../../incidents");

function load(path: string, configPath?: string): { trace: Trace; config: ResolvedConfig } {
  const { trace } = loadTrace(readFileSync(path, "utf8"));
  let config = resolveConfig();
  try {
    if (configPath) config = resolveConfig(parseConfig(readFileSync(configPath, "utf8")));
  } catch {
    // No config next to this fixture.
  }
  return { trace, config };
}

const session = (trace: Trace, config: ResolvedConfig) =>
  createGuardSession({
    config,
    id: trace.id,
    tools: trace.tools,
    source: trace.source,
    metadata: trace.metadata,
  });

describe("replayGuard", () => {
  const files = readdirSync(FIXTURES_DIR).filter(
    (f) => /\.(json|jsonl)$/.test(f) && !f.includes(".expected.") && !f.endsWith(".config.json"),
  );

  it("decides every call exactly as a guard checking that moment would (all fixtures)", () => {
    let calls = 0;
    for (const file of files) {
      const { trace, config } = load(
        join(FIXTURES_DIR, file),
        join(FIXTURES_DIR, file.replace(/\.(json|jsonl)$/, ".config.yaml")),
      );
      const replay = replayGuard(trace.steps, session(trace, config));
      for (const d of replay.decisions) {
        const call = trace.steps[d.stepIndex]!.toolCall!;
        const direct = checkPending({ ...trace, steps: trace.steps.slice(0, d.stepIndex) }, call, {
          config,
        });
        expect(d.decision, `${file} step ${d.stepIndex}`).toBe(direct.decision);
        calls++;
      }
      expect(replay.checked).toBe(trace.steps.filter((s) => s.toolCall).length);
      expect(replay.counts.allow + replay.counts.confirm + replay.counts.block).toBe(
        replay.checked,
      );
    }
    expect(calls).toBeGreaterThan(100);
  });

  it("flags each incident replay at its documented step", () => {
    for (const name of readdirSync(INCIDENTS).filter((n) => !n.includes("."))) {
      const { trace, config } = load(join(INCIDENTS, name, "trace.jsonl"));
      const { flaggedAt } = JSON.parse(
        readFileSync(join(INCIDENTS, name, "expected.json"), "utf8"),
      );
      const replay = replayGuard(trace.steps, session(trace, config));
      const at = replay.decisions.find((d) => d.stepIndex === flaggedAt);
      expect(at?.decision, name).not.toBe("allow");
      expect(at?.rules.length, name).toBeGreaterThan(0);
    }
  });

  it("skips calls the guard wouldn't see, but keeps them as history", () => {
    const { trace } = load(join(INCIDENTS, "pocketos-railway-volume", "trace.jsonl"));
    const replay = replayGuard(trace.steps, session(trace, resolveConfig()), () => false);
    expect(replay.checked).toBe(0);
  });

  it("refuses a session that already has steps", () => {
    const s = createGuardSession();
    s.user("hi");
    expect(() => replayGuard([], s)).toThrow(/fresh session/);
  });
});

describe("decisionChanges", () => {
  it("lists the calls a second config decides differently, and none for the same config", () => {
    const { trace } = load(join(INCIDENTS, "pocketos-railway-volume", "trace.jsonl"));
    const base = replayGuard(trace.steps, session(trace, resolveConfig()));
    const same = replayGuard(trace.steps, session(trace, resolveConfig()));
    expect(decisionChanges(base, same)).toEqual([]);
    const strict = resolveConfig({ guard: { rules: { OR011: "block", OR006: "block" } } });
    const changed = decisionChanges(base, replayGuard(trace.steps, session(trace, strict)));
    expect(changed.length).toBeGreaterThan(0);
    for (const ch of changed) {
      expect(ch.after.decision).toBe("block");
      expect(ch.before.decision).not.toBe("block");
    }
  });
});
