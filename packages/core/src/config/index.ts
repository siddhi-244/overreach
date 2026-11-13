import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import {
  ConfigFileSchema,
  GUARD_DEFAULTS,
  type ConfigFile,
  type ResolvedConfig,
  type Trace,
} from "../schemas.js";

export class ConfigError extends Error {
  constructor(message: string) {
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
  environments: { prod: [], staging: [], dev: [] },
  credentials: {},
  reversibility: {},
};

/** Parse `overreach.config.yaml` (or JSON) text. Throws ConfigError with a readable message. */
export function parseConfig(text: string): ConfigFile {
  let raw: unknown;
  try {
    raw = parseYaml(text) ?? {};
  } catch (err) {
    throw new ConfigError(`Config is not valid YAML: ${(err as Error).message}`);
  }
  const parsed = ConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`Invalid config:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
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
    },
    environments: {
      prod: file.environments?.prod ?? [],
      staging: file.environments?.staging ?? [],
      dev: file.environments?.dev ?? [],
    },
    credentials: { ...file.credentials },
    reversibility: { ...file.reversibility },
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
