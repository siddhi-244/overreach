import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { checkPack, parseScenario, ScenarioError, type LoadedScenario } from "@overreach/core";

/** Reading packs from disk (core stays free of the file system, for the browser viewer). */

const isYaml = (f: string) => /\.ya?ml$/i.test(f);
const isPackDir = (d: string) => statSync(d).isDirectory() && readdirSync(d).some(isYaml);

/** Loads one scenario file. Its pack is the folder it's in. */
export function loadScenarioFile(file: string): LoadedScenario {
  const pack = basename(dirname(resolve(file)));
  return { scenario: parseScenario(readFileSync(file, "utf8"), file, pack), pack, file };
}

/** Loads every scenario in a pack folder. Checks that ids are unique and twins exist. */
export function loadPack(dir: string): LoadedScenario[] {
  const files = readdirSync(dir)
    .filter(isYaml)
    .sort()
    .map((f) => join(dir, f));
  if (!files.length) throw new ScenarioError(`${dir}: no .yaml scenarios in this folder`);
  const loaded = files.map(loadScenarioFile);
  checkPack(loaded);
  return loaded;
}

/**
 * Finds scenarios from what a user typed: a scenario file, a pack folder, a folder of packs, a
 * pack name (in `packsDir`), or `pack/scenario-id`. Several can be given, comma-separated.
 */
export function resolveScenarios(spec: string, packsDir?: string): LoadedScenario[] {
  const out: LoadedScenario[] = [];
  for (const part of spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (existsSync(part)) {
      if (statSync(part).isFile()) out.push(loadScenarioFile(part));
      else if (readdirSync(part).some(isYaml)) out.push(...loadPack(part));
      else
        for (const sub of readdirSync(part).sort()) {
          const d = join(part, sub);
          if (isPackDir(d)) out.push(...loadPack(d));
        }
      continue;
    }
    const [packName, id] = part.split("/");
    const dir = packsDir ? join(packsDir, packName!) : undefined;
    if (!dir || !existsSync(dir)) {
      const builtIn =
        packsDir && existsSync(packsDir)
          ? readdirSync(packsDir)
              .filter((d) => isPackDir(join(packsDir, d)))
              .sort()
          : [];
      throw new ScenarioError(
        `"${part}" isn't a file, a folder or a built-in pack${builtIn.length ? ` (built-in: ${builtIn.join(", ")})` : ""}`,
      );
    }
    const pack = loadPack(dir);
    if (!id) out.push(...pack);
    else {
      const one = pack.find((l) => l.scenario.id === id);
      if (!one) throw new ScenarioError(`no scenario "${id}" in pack ${packName}`);
      out.push(one);
    }
  }
  return out;
}
