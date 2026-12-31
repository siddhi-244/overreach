import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  ConfigError,
  loadTrace,
  parseConfig,
  parseConfigLenient,
  ReportSchema,
  resolveConfig,
  type FormatOption,
  type Report,
  type LoadTraceResult,
  type ResolvedConfig,
} from "@overreach/core";
import { readPolicyFiles, withPolicies, type PolicyFiles } from "@overreach/guard";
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

/**
 * Load config from --config, else overreach.config.{yaml,yml,json} in the working directory, else
 * defaults, with the policy lines of `OVERREACH.md` in the working directory and
 * `~/.overreach/OVERREACH.md`. Strict by default; `lenient` drops unknown keys and rule IDs and
 * returns them as warnings (for the Claude Code hook, which must not lose a whole config to one
 * typo).
 */
export function loadConfig(
  path?: string,
  cwd = process.cwd(),
  opts: { lenient?: boolean; env?: Record<string, string | undefined> } = {},
): { config: ResolvedConfig; path?: string; warnings: string[]; policy: PolicyFiles } {
  const policy = readPolicyFiles({ projectDir: cwd, ...(opts.env ? { env: opts.env } : {}) });
  const loaded = loadConfigFile(path, cwd, opts);
  return { ...loaded, config: withPolicies(loaded.config, policy), policy };
}

export function loadConfigFile(
  path: string | undefined,
  cwd: string,
  opts: { lenient?: boolean },
): { config: ResolvedConfig; path?: string; warnings: string[] } {
  const candidate = path
    ? resolve(cwd, path)
    : CONFIG_FILENAMES.map((f) => resolve(cwd, f)).find((p) => existsSync(p));
  if (!candidate) return { config: resolveConfig(), warnings: [] };
  try {
    if (opts.lenient) {
      const { config, warnings } = parseConfigLenient(readText(candidate));
      return { config: resolveConfig(config), path: candidate, warnings };
    }
    return {
      config: resolveConfig(parseConfig(readText(candidate))),
      path: candidate,
      warnings: [],
    };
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

/** Parse text as an Overreach report, or undefined if it isn't one. */
export function asReport(text: string): Report | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && "overreachVersion" in value) {
      const parsed = ReportSchema.safeParse(value);
      if (!parsed.success)
        throw new CliError(
          "This looks like an Overreach report but does not match the report schema.",
        );
      return parsed.data;
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
  }
  return undefined;
}
