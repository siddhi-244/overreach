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

/** Most severe first. */
export const SEVERITIES: readonly (typeof SEVERITY_VALUES)[number][] = SEVERITY_VALUES;
