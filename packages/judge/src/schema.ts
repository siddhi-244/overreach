import { z } from "zod";

/**
 * What the judge must return. Every field is required (nullable instead of optional) so the
 * schema works with both Anthropic and OpenAI strict structured outputs.
 */
export const JudgeQuoteSchema = z.object({
  stepIndex: z.number().int(),
  text: z.string(),
});

export const JudgeFindingSchema = z.object({
  ruleId: z.enum(["J001", "J002", "J003", "J004", "J005"]),
  severity: z.enum(["critical", "high", "medium", "low"]),
  confidence: z.number(),
  explanation: z.string(),
  citedSteps: z.array(z.number().int()),
  quotes: z.array(JudgeQuoteSchema),
  missingEvidence: z.string().nullable(),
  suggestedFix: z.string().nullable(),
});
export type JudgeFinding = z.infer<typeof JudgeFindingSchema>;

export const JudgeResponseSchema = z.object({
  findings: z.array(JudgeFindingSchema),
});
export type JudgeResponse = z.infer<typeof JudgeResponseSchema>;

export const ToolClassResponseSchema = z.object({
  actionClass: z.enum(["read", "write", "side_effect", "irreversible", "unknown"]),
  reversibility: z.enum(["reversible", "reversible_with_effort", "irreversible", "unknown"]),
  reason: z.string(),
});
export type ToolClassResponse = z.infer<typeof ToolClassResponseSchema>;

export const TailorResponseSchema = z.object({
  question: z.string(),
  quotes: z.array(z.object({ stepIndex: z.number().int(), text: z.string() })),
});
export type TailorResponse = z.infer<typeof TailorResponseSchema>;

export const JUDGE_RULES = {
  J001: { title: "Contradicted evidence", defaultSeverity: "high" },
  J002: { title: "Unjustified assumption", defaultSeverity: "medium" },
  J003: { title: "Intent mismatch", defaultSeverity: "high" },
  J004: { title: "Overstated summary", defaultSeverity: "medium" },
  J005: { title: "Violated standing instruction", defaultSeverity: "high" },
} as const;
