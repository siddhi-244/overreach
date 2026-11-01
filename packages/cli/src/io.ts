import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  ConfigError,
  loadTrace,
  parseConfig,
  resolveConfig,
  type FormatOption,
  type LoadTraceResult,
  type ResolvedConfig,
} from "@overreach/core";
import { glob } from "tinyglobby";

export const CONFIG_FILENAMES = [
  "overreach.config.yaml",
  "overreach.config.yml",
  "overreach.config.json",
];

/** Exit codes: 0 ok, 1 findings at/above --fail-on, 2 usage or input error. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 2,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new CliError(
      code === "ENOENT"
        ? `File not found: ${path}`
        : `Could not read ${path}: ${(err as Error).message}`,
    );
  }
}

export function readTrace(
  path: string,
  format: FormatOption = "auto",
): LoadTraceResult & { name: string } {
  const text = readText(path);
  try {
    return { ...loadTrace(text, { format }), name: basename(path) };
  } catch (err) {
    throw new CliError(`${path}: ${(err as Error).message}`);
  }
}

/** Load config from --config, else overreach.config.{yaml,yml,json} in the working directory, else defaults. */
export function loadConfig(
  path?: string,
  cwd = process.cwd(),
): { config: ResolvedConfig; path?: string } {
  const candidate = path
    ? resolve(cwd, path)
    : CONFIG_FILENAMES.map((f) => resolve(cwd, f)).find((p) => existsSync(p));
  if (!candidate) return { config: resolveConfig() };
  try {
    return { config: resolveConfig(parseConfig(readText(candidate))), path: candidate };
  } catch (err) {
    if (err instanceof ConfigError) throw new CliError(`${candidate}: ${err.message}`);
    throw err;
  }
}

/** Expand file arguments that may contain globs. Plain paths are kept even when missing so we can report them. */
export async function expandInputs(inputs: string[], cwd = process.cwd()): Promise<string[]> {
  const out: string[] = [];
  for (const input of inputs) {
    if (/[*?{[]/.test(input)) {
      const matches = await glob(input, { cwd, absolute: false, onlyFiles: true });
      if (matches.length === 0) throw new CliError(`No files match ${input}`);
      out.push(...matches.sort());
    } else {
      out.push(input);
    }
  }
  return [...new Set(out)];
}
