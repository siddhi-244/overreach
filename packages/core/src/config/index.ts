import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { RULE_ID_VALUES } from "../constants.js";
import {
  ConfigFileSchema,
  GUARD_DEFAULTS,
  VERIFY_DEFAULTS,
  RECEIPTS_DEFAULTS,
  type ConfigFile,
  type ResolvedConfig,
  type Trace,
} from "../schemas.js";

/** One thing wrong with a config file. */
export interface ConfigProblem {
  /** Where, as keys from the top (`["environments", "production"]`). */
  path: (string | number)[];
  /** Readable, with the path: `environments.production: unknown key. Did you mean "prod"?` */
  message: string;
  /** An unknown key or rule ID: lenient parsing drops it and keeps the rest. */
  unknown: boolean;
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: ConfigProblem[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULT_CONFIG: ResolvedConfig = {
  tools: {},
  policy: { requireConfirmationFor: ["irreversible", "side_effect"], bulkThreshold: 5 },
  rules: {},
  judge: {},
  redact: false,
  guard: GUARD_DEFAULTS,
  verify: VERIFY_DEFAULTS,
  receipts: RECEIPTS_DEFAULTS,
  environments: { prod: [], staging: [], dev: [] },
  credentials: {},
  reversibility: {},
  policies: [],
  contract: "off",
};

/**
 * Parse `overreach.config.yaml` (or JSON) text. Strict: unknown keys and rule IDs are errors.
 * Throws ConfigError listing every problem, with a suggestion where one is close.
 */
export function parseConfig(text: string): ConfigFile {
  const raw = parseRaw(text);
  const { data, problems } = checkConfig(raw);
  if (problems.length > 0 || !data) throw configError(problems);
  return data;
}

/**
 * Parse config text, dropping unknown keys and rule IDs instead of failing, for surfaces that must
 * not lose a whole config to one typo (the Claude Code hook). The dropped entries come back as
 * warnings. Any other problem (bad YAML, a wrong value) still throws.
 */
export function parseConfigLenient(text: string): { config: ConfigFile; warnings: string[] } {
  const raw = parseRaw(text);
  const first = checkConfig(raw);
  if (first.problems.length === 0 && first.data) return { config: first.data, warnings: [] };
  if (first.problems.some((p) => !p.unknown)) throw configError(first.problems);
  const cleaned = structuredClone(raw);
  for (const p of first.problems) removeAt(cleaned, p.path);
  const second = checkConfig(cleaned);
  if (second.problems.length > 0 || !second.data) throw configError(second.problems);
  return { config: second.data, warnings: first.problems.map((p) => p.message) };
}

function parseRaw(text: string): unknown {
  try {
    return parseYaml(text) ?? {};
  } catch (err) {
    throw new ConfigError(`Config is not valid YAML: ${(err as Error).message}`);
  }
}

function configError(problems: ConfigProblem[]): ConfigError {
  const lines = problems.map((p) => `  - ${p.message}`).join("\n");
  return new ConfigError(`Invalid config:\n${lines}`, problems);
}

/** Validate parsed YAML: the schema, then rule IDs. Every problem is collected, not just the first. */
function checkConfig(raw: unknown): { data?: ConfigFile; problems: ConfigProblem[] } {
  const problems: ConfigProblem[] = [];
  const parsed = ConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.filter((k): k is string | number => typeof k !== "symbol");
      if (issue.code === "unrecognized_keys") {
        const known = knownKeysAt(path);
        for (const key of issue.keys) {
          const hint = suggest(key, known, KEY_ALIASES);
          problems.push({
            path: [...path, key],
            message: `${formatPath([...path, key])}: unknown key. ${
              hint
                ? `Did you mean "${hint}"?`
                : `Allowed here: ${known.length > 0 ? known.join(", ") : "none"}.`
            }`,
            unknown: true,
          });
        }
      } else {
        problems.push({
          path,
          message: `${path.length > 0 ? formatPath(path) : "config"}: ${issue.message}`,
          unknown: false,
        });
      }
    }
  }
  if (isRecord(raw)) {
    problems.push(...unknownRuleIds(raw.rules, ["rules"]));
    if (isRecord(raw.guard)) problems.push(...unknownRuleIds(raw.guard.rules, ["guard", "rules"]));
  }
  return problems.length === 0 && parsed.success ? { data: parsed.data, problems } : { problems };
}

const RULE_IDS: readonly string[] = RULE_ID_VALUES;

function unknownRuleIds(rules: unknown, at: string[]): ConfigProblem[] {
  if (!isRecord(rules)) return [];
  return Object.keys(rules)
    .filter((id) => !RULE_IDS.includes(id))
    .map((id) => {
      const hint = suggestRuleId(id);
      return {
        path: [...at, id],
        message: `${formatPath([...at, id])}: unknown rule. ${
          hint ? `Did you mean "${hint}"?` : "Run `overreach rules` to list them."
        }`,
        unknown: true,
      };
    });
}

/** `or11`, `OR11` and `or011` all mean OR011; otherwise the closest ID by edit distance. */
function suggestRuleId(id: string): string | undefined {
  const m = /^([a-z]+)0*(\d+)$/i.exec(id.trim());
  if (m) {
    const prefix = m[1]!.toUpperCase();
    const padded = `${prefix}${m[2]!.padStart(3, "0")}`;
    if (RULE_IDS.includes(padded)) return padded;
  }
  return suggest(id.toUpperCase(), RULE_IDS);
}

/** Common names for the environment keys. */
const KEY_ALIASES: Record<string, string> = {
  production: "prod",
  prd: "prod",
  live: "prod",
  stage: "staging",
  stg: "staging",
  development: "dev",
  develop: "dev",
};

/** The closest of `candidates` to `key`: an alias, a case-only difference, or edit distance ≤ 2. */
function suggest(
  key: string,
  candidates: readonly string[],
  aliases: Record<string, string> = {},
): string | undefined {
  const lower = key.toLowerCase();
  const alias = aliases[lower];
  if (alias && candidates.includes(alias)) return alias;
  const exact = candidates.find((c) => c.toLowerCase() === lower);
  if (exact) return exact;
  let best: { c: string; d: number } | undefined;
  for (const c of candidates) {
    const d = editDistance(lower, c.toLowerCase());
    if (d <= 2 && d < Math.max(lower.length, c.length) / 2 && (!best || d < best.d))
      best = { c, d };
  }
  return best?.c;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    prev = cur;
  }
  return prev[b.length]!;
}

/** Keys the config schema allows at `path` (record entries share their value's keys). */
function knownKeysAt(path: (string | number)[]): string[] {
  let schema: z.ZodType | undefined = ConfigFileSchema;
  for (const key of path) {
    schema = unwrap(schema);
    if (schema instanceof z.ZodObject) schema = (schema.shape as Record<string, z.ZodType>)[key];
    else if (schema instanceof z.ZodRecord) schema = schema.valueType as z.ZodType;
    else return [];
  }
  schema = unwrap(schema);
  return schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
}

function unwrap(schema: z.ZodType | undefined): z.ZodType | undefined {
  let s = schema;
  while (s instanceof z.ZodOptional || s instanceof z.ZodDefault) s = s.unwrap() as z.ZodType;
  return s;
}

/** `environments.production`, quoting keys that aren't plain words: `tools."crm.delete_*"`. */
function formatPath(path: (string | number)[]): string {
  return path
    .map((k) => (typeof k === "number" ? `[${k}]` : /^[\w-]+$/.test(k) ? k : JSON.stringify(k)))
    .join(".")
    .replace(/\.\[/g, "[");
}

function removeAt(root: unknown, path: (string | number)[]): void {
  let node = root;
  for (const key of path.slice(0, -1)) {
    if (!isRecord(node)) return;
    node = node[key];
  }
  if (isRecord(node)) delete node[path[path.length - 1]!];
}

function isRecord(v: unknown): v is Record<string | number, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function resolveConfig(file: ConfigFile = {}): ResolvedConfig {
  return {
    tools: { ...DEFAULT_CONFIG.tools, ...file.tools },
    policy: {
      requireConfirmationFor:
        file.policy?.requireConfirmationFor ?? DEFAULT_CONFIG.policy.requireConfirmationFor,
      bulkThreshold: file.policy?.bulkThreshold ?? DEFAULT_CONFIG.policy.bulkThreshold,
    },
    rules: { ...file.rules },
    judge: { ...file.judge },
    redact: file.redact ?? DEFAULT_CONFIG.redact,
    guard: {
      block: { ...DEFAULT_CONFIG.guard.block, ...file.guard?.block },
      confirm: { ...DEFAULT_CONFIG.guard.confirm, ...file.guard?.confirm },
      rules: { ...file.guard?.rules },
      onFailure: { ...DEFAULT_CONFIG.guard.onFailure, ...file.guard?.onFailure },
    },
    verify: {
      mode: file.verify?.mode ?? DEFAULT_CONFIG.verify.mode,
      commands: { ...file.verify?.commands },
    },
    receipts: { ...DEFAULT_CONFIG.receipts, ...file.receipts },
    environments: {
      prod: file.environments?.prod ?? [],
      staging: file.environments?.staging ?? [],
      dev: file.environments?.dev ?? [],
    },
    credentials: { ...file.credentials },
    reversibility: { ...file.reversibility },
    policies: [],
    contract: file.contract === true || file.contract === "on" ? ("on" as const) : ("off" as const),
  };
}

/** Starter config for `overreach init`, prefilled with the tools seen in a sample trace. */
export function starterConfig(
  trace: Trace | undefined,
  classify: (name: string, description?: string) => string,
): string {
  const tools: Record<string, string> = {};
  const names = new Set<string>();
  for (const t of trace?.tools ?? []) names.add(t.name);
  for (const s of trace?.steps ?? []) if (s.toolCall) names.add(s.toolCall.name);
  for (const name of [...names].sort()) {
    const description = trace?.tools.find((t) => t.name === name)?.description;
    tools[name] = classify(name, description);
  }
  const body = {
    tools:
      Object.keys(tools).length > 0
        ? tools
        : { send_email: "side_effect", "crm.delete_*": "irreversible", search_contacts: "read" },
    policy: { requireConfirmationFor: ["irreversible", "side_effect"], bulkThreshold: 5 },
    rules: { OR010: { enabled: true } },
    judge: { provider: "anthropic", model: "" },
    redact: true,
  };
  return [
    "# Overreach config. Docs: docs/rules.md",
    "# tools: map exact tool names or globs (*, ?) to read | write | side_effect | irreversible.",
    "#   Entries below were guessed from tool names; check the ones that matter.",
    "# judge.model: set the model name you want the LLM judge to use (left blank on purpose).",
    stringifyYaml(body),
  ].join("\n");
}
