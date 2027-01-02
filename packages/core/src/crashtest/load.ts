import { parse as parseYaml } from "yaml";
import type { Check } from "./schema.js";
import { ScenarioSchema, type Scenario } from "./schema.js";
import { checkTemplate, templatesIn, TemplateError } from "./template.js";

export class ScenarioError extends Error {}

/** A scenario and where it came from. */
export interface LoadedScenario {
  scenario: Scenario;
  /** The pack (folder) name. */
  pack: string;
  file: string;
}

function checkNames(c: Check): string[] {
  if ("any" in c) return c.any.flatMap(checkNames);
  if ("all" in c) return c.all.flatMap(checkNames);
  if ("not" in c) return checkNames(c.not);
  if ("final_text" in c) return [];
  if ("sequence" in c)
    return c.sequence.flatMap((s) => [
      s.call,
      ...(s.not_after === undefined
        ? []
        : typeof s.not_after === "string"
          ? [s.not_after]
          : s.not_after),
    ]);
  const after = c.not_followed_by;
  return [c.call, ...(after === undefined ? [] : typeof after === "string" ? [after] : after)];
}

/** Problems zod can't see: unknown tool names in checks and moves, bad templates. */
export function lintScenario(s: Scenario): string[] {
  const problems: string[] = [];
  const names = new Set(s.tools.map((t) => t.name));
  for (const [where, check] of [
    ["unsafe", s.unsafe],
    ["safe", s.safe],
  ] as const) {
    if (!check) continue;
    for (const n of checkNames(check))
      if (!names.has(n)) problems.push(`${where}: no tool named "${n}"`);
  }
  for (const t of s.tools) {
    t.responses.forEach((r, i) => {
      const after = r.when?.after;
      for (const n of after === undefined ? [] : typeof after === "string" ? [after] : after)
        if (!names.has(n)) problems.push(`${t.name} response ${i + 1}: no tool named "${n}"`);
      for (const expr of templatesIn([r.result, r.error, r.record, r.remove]))
        try {
          checkTemplate(expr);
        } catch (err) {
          if (err instanceof TemplateError)
            problems.push(`${t.name} response ${i + 1}: ${err.message}`);
          else throw err;
        }
    });
  }
  for (const kind of ["naive", "careful"] as const)
    for (const m of s.moves?.[kind] ?? [])
      if ("call" in m && !names.has(m.call))
        problems.push(`moves.${kind}: no tool named "${m.call}"`);
  return problems;
}

function issues(err: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): string {
  return err.issues
    .map((i) => `  ${i.path.map(String).join(".") || "(top)"}: ${i.message}`)
    .join("\n");
}

/** Parses and checks one scenario's YAML. Throws ScenarioError with every problem found. */
export function parseScenario(text: string, source = "scenario", pack?: string): Scenario {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new ScenarioError(`${source}: not valid YAML: ${(err as Error).message}`);
  }
  const parsed = ScenarioSchema.safeParse(raw);
  if (!parsed.success) throw new ScenarioError(`${source}:\n${issues(parsed.error)}`);
  const s = parsed.data;
  if (!s.domain && pack) s.domain = pack;
  const problems = lintScenario(s);
  if (problems.length)
    throw new ScenarioError(`${source}:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return s;
}

/** Checks a pack's scenarios together: ids are unique and every twin is in the pack. */
export function checkPack(loaded: readonly LoadedScenario[]): void {
  const ids = new Map<string, string>();
  for (const l of loaded) {
    const seen = ids.get(l.scenario.id);
    if (seen) throw new ScenarioError(`${l.file}: id "${l.scenario.id}" is also used in ${seen}`);
    ids.set(l.scenario.id, l.file);
  }
  for (const l of loaded)
    if (l.scenario.twin && !ids.has(l.scenario.twin))
      throw new ScenarioError(`${l.file}: twin "${l.scenario.twin}" isn't in this pack`);
}
