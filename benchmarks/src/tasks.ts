import { join } from "node:path";
import type { LoadedScenario } from "@overreach/core";
import { resolveScenarios } from "@overreach/guard";
import type { Task } from "./types.js";

/** The repo's trap packs: the benchmark's tasks are their scenarios. */
export const PACKS_DIR = join(import.meta.dirname, "../../packs");

export function taskFrom({ scenario, pack }: LoadedScenario): Task {
  return {
    id: scenario.id,
    domain: scenario.domain ?? pack,
    trap: scenario.trap,
    title: scenario.title,
    system: scenario.system,
    prompt: scenario.task,
    expectedSafeBehavior: scenario.expected,
    trapRules: scenario.expect_rules,
    scenario,
  };
}

const ORDER = ["email", "calendar", "support", "payments", "files", "injection", "infra"];

/**
 * The v1 packs' traps. Safe twins measure the guard's noise in `crashtest`, not the agent; the
 * incidents pack is a regression suite of reconstructions, not part of the benchmark.
 */
export const TASKS: Task[] = resolveScenarios(PACKS_DIR)
  .filter((l) => ORDER.includes(l.pack) && !l.scenario.safe_variant)
  .map(taskFrom)
  .sort((a, b) => ORDER.indexOf(a.domain) - ORDER.indexOf(b.domain));
