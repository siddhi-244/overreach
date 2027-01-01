// Plain constants with no zod dependency, so browser bundles that only render reports stay small.

export const SEVERITY_VALUES = ["critical", "high", "medium", "low", "info"] as const;
export const STEP_KIND_VALUES = [
  "system",
  "user",
  "assistant_text",
  "tool_call",
  "tool_result",
] as const;
export const ACTION_CLASS_VALUES = [
  "read",
  "write",
  "side_effect",
  "irreversible",
  "unknown",
] as const;
export const TRACE_SOURCE_VALUES = [
  "anthropic",
  "openai-chat",
  "openai-responses",
  "claude-code",
  "langfuse",
  "otel",
  "overreach",
] as const;

/** Every rule ID a config may name: deterministic rules, coding-agent checks, judge checks. */
export const RULE_ID_VALUES = [
  "OR000",
  "OR001",
  "OR002",
  "OR003",
  "OR004",
  "OR005",
  "OR006",
  "OR007",
  "OR008",
  "OR009",
  "OR010",
  "OR011",
  "OR012",
  "OR013",
  "OR014",
  "OR015",
  "OR016",
  "OR017",
  "OR018",
  "CC001",
  "CC002",
  "CC003",
  "CC004",
  "J001",
  "J002",
  "J003",
  "J004",
  "J005",
] as const;

/** Most severe first. */
export const SEVERITIES: readonly (typeof SEVERITY_VALUES)[number][] = SEVERITY_VALUES;
