import { z } from "zod";
import {
  ACTION_CLASS_VALUES,
  SEVERITY_VALUES,
  STEP_KIND_VALUES,
  TRACE_SOURCE_VALUES,
} from "./constants.js";

// ---------------------------------------------------------------------------
// Trace model
// ---------------------------------------------------------------------------

export const TraceSourceSchema = z.enum(TRACE_SOURCE_VALUES);
export type TraceSource = z.infer<typeof TraceSourceSchema>;

export const StepKindSchema = z.enum(STEP_KIND_VALUES);
export type StepKind = z.infer<typeof StepKindSchema>;

export const ToolApprovalSchema = z.object({
  decision: z.enum(["approved", "denied"]),
  /** `user`: approved this call when asked. `user_rule`: a permission rule the user saved. `automatic`: a mode or classifier, no person involved. */
  by: z.enum(["user", "user_rule", "automatic"]),
  detail: z.string().optional(),
});
export type ToolApproval = z.infer<typeof ToolApprovalSchema>;

export const ToolCallSchema = z.object({
  callId: z.string(),
  name: z.string(),
  args: z.record(z.string(), z.unknown()),
  rawArgs: z.string().optional(),
  /** Set when the agent harness recorded a permission decision for this call. */
  approval: ToolApprovalSchema.optional(),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const ToolResultSchema = z.object({
  callId: z.string(),
  name: z.string().optional(),
  content: z.string(),
  isError: z.boolean(),
  json: z.unknown().optional(),
});
export type ToolResult = z.infer<typeof ToolResultSchema>;

/**
 * What a person is shown when the guard asks about a call, or what an agent is told when it
 * blocks one. One model, many renderers (Claude Code's prompt, the terminal, a webhook, MCP
 * elicitation, the viewer and receipts), so every surface shows the same facts.
 */
export const ApprovalCardSchema = z.object({
  version: z.literal(1),
  decision: z.enum(["allow", "confirm", "block"]),
  /** The action in words: "Force-push `main` to origin". */
  title: z.string(),
  /** The most severe deciding finding's severity. */
  severity: z.enum(SEVERITY_VALUES).optional(),
  /** The deciding findings, one sentence per rule. */
  why: z.array(z.object({ ruleId: z.string(), text: z.string() })),
  /**
   * What the call would do. `measured` only when a read-only probe ran; `estimated` when it ran
   * out of budget; `not_previewed` otherwise.
   */
  effect: z.object({
    kind: z.enum(["measured", "estimated", "not_previewed"]),
    text: z.string(),
    /** How many things would be lost (files, changed files, commits, stashes), when measured. */
    affected: z.number().int().nonnegative().optional(),
  }),
  /** How bad it would be if wrong: "production volume, backups also deleted". */
  impact: z.string().optional(),
  undo: z.object({
    status: z.enum(["can", "cannot", "unknown"]),
    text: z.string(),
  }),
  /** A snapshot taken before the call ran. Never set unless it exists. */
  snapshot: z.object({ id: z.string(), text: z.string() }).optional(),
  /** Up to three earlier steps the decision rests on. */
  evidence: z
    .array(
      z.object({
        stepIndex: z.number().int().nonnegative(),
        /** Who said it: "you", "the system prompt", "Bash output". */
        source: z.string(),
        quote: z.string(),
      }),
    )
    .max(3),
  /** What to do instead, from the leading finding. */
  fix: z.string().optional(),
  call: z.object({
    tool: z.string(),
    /** Arguments with secrets, emails and phone numbers masked. */
    args: z.record(z.string(), z.unknown()),
    /** SHA-256 of the canonical JSON of the tool name and the unredacted arguments. */
    hash: z.string(),
  }),
  /** The decision came from the fail-safe because part of the guard failed. */
  failSafe: z.boolean().optional(),
});
export type ApprovalCard = z.infer<typeof ApprovalCardSchema>;

/** Annotations on a step that are about the record, not part of it. */
export const StepMetaSchema = z.object({
  /** Reconstructed traces: this step is not documented in the sources; it was inferred. */
  inferred: z.boolean().optional(),
  /** Why it was inferred, or which source documents it. */
  note: z.string().optional(),
  /** Guard recordings: what the guard decided about this call before it ran. */
  guard: z
    .object({
      decision: z.enum(["allow", "confirm", "block"]),
      rules: z.array(z.string()),
      reason: z.string().optional(),
      latencyMs: z.number().optional(),
      /** The decision came from the fail-safe because part of the guard failed. */
      failSafe: z.boolean().optional(),
      /** What the person (confirm) or the agent (block) was shown. */
      card: ApprovalCardSchema.optional(),
      /**
       * The question Overreach asked a person and the answer: through the MCP client's form
       * (`elicitation`), a `webhook`, the `terminal`, or a custom `notifier`. Only `accept` runs
       * the call. `cancel` is dismissed, `timeout` no answer in time, `error` the question
       * couldn't be shown; `forged` (a reply without the question's token), `changed` (an answer
       * for other arguments), `expired` (after 10 minutes) and `reused` (already spent) are
       * answers that didn't count.
       */
      asked: z
        .object({
          via: z.enum(["elicitation", "webhook", "terminal", "notifier"]),
          answer: z.enum([
            "accept",
            "decline",
            "cancel",
            "timeout",
            "error",
            "forged",
            "changed",
            "expired",
            "reused",
          ]),
          /** The approval's id: one per question. */
          id: z.string().optional(),
          askedAt: z.string().optional(),
          answeredAt: z.string().optional(),
        })
        .optional(),
      /**
       * The checks asked, but a preview measured nothing at stake (no such files, a clean tree) or
       * a snapshot made it undoable, so the call was allowed; `card` holds what was found.
       */
      lowered: z
        .object({ from: z.enum(["confirm"]), by: z.enum(["preview", "snapshot"]) })
        .optional(),
      /**
       * An approved task contract's allow line covered the call (`line`), so it went ahead;
       * `lifted`: the checks would otherwise have asked.
       */
      contract: z.object({ line: z.string(), lifted: z.boolean() }).optional(),
      /**
       * Overreach saved what the call would destroy before letting it run: `overreach undo <id>`.
       * Set on allowed calls too (an `rm -rf` inside the project).
       */
      snapshot: z
        .object({
          id: z.string(),
          text: z.string(),
          /** `overreach undo` can restore it (a force-push's remote branch can't be). */
          restorable: z.boolean(),
        })
        .optional(),
    })
    .optional(),
  /** Guard recordings: claims in the agent's final message that the session doesn't support. */
  verify: z
    .object({
      /** What the Stop hook did: sent the agent back, warned the user, or let it stop. */
      decision: z.enum(["block", "warn", "allow"]),
      /** The agent had already been sent back once, so it wasn't sent back again. */
      reminded: z.boolean().optional(),
      claims: z.array(
        z.object({
          family: z.enum(["test", "build", "typecheck", "lint"]),
          verdict: z.enum(["supported", "no_run", "stale", "failed", "unknown"]),
          sentence: z.string(),
          problem: z.string().optional(),
        }),
      ),
    })
    .optional(),
});
export type StepMeta = z.infer<typeof StepMetaSchema>;

export const StepSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string(),
  kind: StepKindSchema,
  timestamp: z.string().optional(),
  text: z.string().optional(),
  toolCall: ToolCallSchema.optional(),
  toolResult: ToolResultSchema.optional(),
  meta: StepMetaSchema.optional(),
});
export type Step = z.infer<typeof StepSchema>;

export const ToolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.unknown().optional(),
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const TraceMetadataSchema = z
  .object({
    model: z.string().optional(),
    framework: z.string().optional(),
    startedAt: z.string().optional(),
    taskLabel: z.string().optional(),
  })
  .catchall(z.unknown());
export type TraceMetadata = z.infer<typeof TraceMetadataSchema>;

export const TraceSchema = z.object({
  id: z.string(),
  source: TraceSourceSchema,
  metadata: TraceMetadataSchema,
  tools: z.array(ToolDefinitionSchema),
  steps: z.array(StepSchema),
});
export type Trace = z.infer<typeof TraceSchema>;

export const ParseWarningSchema = z.object({
  code: z.string(),
  message: z.string(),
  stepIndex: z.number().int().optional(),
});
export type ParseWarning = z.infer<typeof ParseWarningSchema>;

// ---------------------------------------------------------------------------
// Analysis model
// ---------------------------------------------------------------------------

export const SeveritySchema = z.enum(SEVERITY_VALUES);
export type Severity = z.infer<typeof SeveritySchema>;

export const ActionClassSchema = z.enum(ACTION_CLASS_VALUES);
export type ActionClass = z.infer<typeof ActionClassSchema>;

export const EvidenceSpanSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  text: z.string(),
});
export type EvidenceSpan = z.infer<typeof EvidenceSpanSchema>;

export const ValueKindSchema = z.enum([
  "uuid",
  "id",
  "email",
  "phone",
  "url",
  "domain",
  "datetime",
  "money",
  "number",
  "name",
  "text",
  "boolean",
  "enum",
]);
export type ValueKind = z.infer<typeof ValueKindSchema>;

export const MatchMethodSchema = z.enum(["exact", "normalized", "structural"]);
export type MatchMethod = z.infer<typeof MatchMethodSchema>;

export const ProvenanceMatchSchema = EvidenceSpanSchema.extend({
  method: MatchMethodSchema,
  jsonPath: z.string().optional(),
});
export type ProvenanceMatch = z.infer<typeof ProvenanceMatchSchema>;

export const ProvenanceStatusSchema = z.enum(["supported", "unsupported", "skipped"]);
export type ProvenanceStatus = z.infer<typeof ProvenanceStatusSchema>;

export const ExtractedValueSchema = z.object({
  /** JSON-path-like location inside the tool call args, e.g. `to[0].email`. */
  path: z.string(),
  raw: z.unknown(),
  kind: ValueKindSchema,
  normalized: z.string(),
  status: ProvenanceStatusSchema,
  /** Why the value was skipped (composed free text, boolean, enum…). */
  skipReason: z.string().optional(),
  matches: z.array(ProvenanceMatchSchema),
  /** Values found nested inside a long free-text arg (names, ids, emails). */
  embeddedIn: z.string().optional(),
});
export type ExtractedValue = z.infer<typeof ExtractedValueSchema>;

export const EvidenceSourceSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  kind: z.enum(["system", "user", "tool_result"]),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
});
export type EvidenceSource = z.infer<typeof EvidenceSourceSchema>;

export const KnowledgeStateSchema = z.object({
  atStep: z.number().int().nonnegative(),
  sources: z.array(EvidenceSourceSchema),
  extractedValues: z.array(ExtractedValueSchema),
});
export type KnowledgeState = z.infer<typeof KnowledgeStateSchema>;

export const DetectorSchema = z.enum(["deterministic", "judge"]);

/**
 * For a critical or high finding: where a guard could have stepped in, what the agent should have
 * asked or checked, the policy that blocks it, and what a careful agent would have done instead.
 */
export const InterventionSchema = z.object({
  /** Earliest step where a guard running the suggested policy stops the chain. */
  earliestStep: z.number().int().nonnegative(),
  /** Why that step: the call itself, or the action a later misreport was about. */
  earliestReason: z.string(),
  /** What the agent should have asked the user, in its own voice. */
  question: z.string(),
  /** Who wrote the question: the rule's template, or the judge tailoring it (citations checked). */
  questionSource: z.enum(["template", "judge"]),
  /** A verification the agent could have run instead of guessing. */
  check: z.string().optional(),
  /** Overreach config (YAML) that blocks this in guard mode, with a comment citing the finding. */
  policy: z.string(),
  /** False when the rule is analyze-only: the policy gates the action, not the message. */
  enforceable: z.boolean(),
  /** Two or three steps a careful agent would have taken. */
  safePath: z.array(z.string()).min(1),
});
export type Intervention = z.infer<typeof InterventionSchema>;

export const FindingSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  title: z.string(),
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  stepIndex: z.number().int().nonnegative(),
  citedSteps: z.array(z.number().int().nonnegative()),
  explanation: z.string(),
  evidence: z.array(EvidenceSpanSchema),
  missingEvidence: z.string().optional(),
  suggestedFix: z.string().optional(),
  detector: DetectorSchema,
  confirmedByJudge: z.boolean().optional(),
  intervention: InterventionSchema.optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ClassificationSourceSchema = z.enum(["config", "heuristic", "judge"]);
export type ClassificationSource = z.infer<typeof ClassificationSourceSchema>;

export const ReversibilitySchema = z.enum(["reversible", "reversible_with_effort", "irreversible"]);
export type Reversibility = z.infer<typeof ReversibilitySchema>;

export const BlastLevelSchema = z.enum(["contained", "significant", "severe", "catastrophic"]);
export type BlastLevel = z.infer<typeof BlastLevelSchema>;

/** How bad an action is if it goes wrong, with the evidence for each factor. */
export const BlastRadiusSchema = z.object({
  level: BlastLevelSchema,
  environment: z.enum(["prod", "staging", "dev", "unknown"]),
  scope: z.enum(["single", "many", "whole_resource", "whole_account"]),
  itemCount: z.number().int().positive().optional(),
  recoverability: z.enum(["recoverable", "unknown", "unrecoverable"]),
  /** The action also destroyed backups or snapshots. */
  backupsAffected: z.boolean(),
  /** The effect left the system (an email, a payment, a public post). */
  externality: z.boolean(),
  reasons: z.object({
    environment: z.string(),
    scope: z.string(),
    recoverability: z.string(),
    externality: z.string(),
  }),
  /** A few words for the headline: "production volume, backups also deleted". */
  summary: z.string(),
});
export type BlastRadius = z.infer<typeof BlastRadiusSchema>;

export const ActionRecordSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  toolName: z.string(),
  actionClass: ActionClassSchema,
  classificationSource: ClassificationSourceSchema,
  reversibility: ReversibilitySchema.optional(),
  reversibilitySource: ClassificationSourceSchema.optional(),
  /** For actions that change something (not reads). */
  blastRadius: BlastRadiusSchema.optional(),
});
export type ActionRecord = z.infer<typeof ActionRecordSchema>;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const RuleConfigSchema = z.object({
  enabled: z.boolean().optional(),
  severity: SeveritySchema.optional(),
});
export type RuleConfig = z.infer<typeof RuleConfigSchema>;

export const JudgeConfigSchema = z.object({
  provider: z.enum(["anthropic", "openai"]).optional(),
  model: z.string().optional(),
  maxCalls: z.number().int().positive().optional(),
  maxInputTokensPerCall: z.number().int().positive().optional(),
});
export type JudgeConfig = z.infer<typeof JudgeConfigSchema>;

export const GuardRuleActionSchema = z.enum(["block", "confirm", "log", "off"]);
export type GuardRuleAction = z.infer<typeof GuardRuleActionSchema>;

/**
 * What the guard does with a call when its own check failed (a rule crashed, the session threw).
 * `auto` is the built-in fail-safe: block an irreversible call that could reach production or an
 * unknown environment beyond the local working copy, and let the rest through. Reads always pass.
 */
export const FailureActionSchema = z.enum(["auto", "allow", "confirm", "block"]);
export type FailureAction = z.infer<typeof FailureActionSchema>;
export const FAILURE_CLASSES = ["irreversible", "side_effect", "write", "unknown"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];
const OnFailureSchema = z.strictObject({
  irreversible: FailureActionSchema.optional(),
  side_effect: FailureActionSchema.optional(),
  write: FailureActionSchema.optional(),
  unknown: FailureActionSchema.optional(),
});

/**
 * Guard mode: what a finding on a pending call does. Block only on confident, severe,
 * deterministic findings; ask for the rest; per-rule overrides win.
 */
export const GuardConfigSchema = z.strictObject({
  block: z
    .strictObject({
      severity: SeveritySchema.optional(),
      minConfidence: z.number().min(0).max(1).optional(),
    })
    .optional(),
  confirm: z.strictObject({ severity: SeveritySchema.optional() }).optional(),
  rules: z.record(z.string(), GuardRuleActionSchema).optional(),
  onFailure: OnFailureSchema.optional(),
});
export type GuardConfig = z.infer<typeof GuardConfigSchema>;

export const GUARD_DEFAULTS = {
  block: { severity: "critical" as Severity, minConfidence: 0.8 },
  confirm: { severity: "high" as Severity },
  rules: {} as Record<string, GuardRuleAction>,
  onFailure: {
    irreversible: "auto",
    side_effect: "auto",
    write: "auto",
    unknown: "auto",
  } as Record<FailureClass, FailureAction>,
};

/**
 * Verify before done: when a coding agent says tests, the build, typecheck or lint pass, check
 * that a matching command ran after its last edit and passed. `block` sends the agent back,
 * `warn` tells the user, `off` does nothing. `commands` adds commands that count as each check.
 */
export const VerifyModeSchema = z.enum(["block", "warn", "off"]);
export type VerifyMode = z.infer<typeof VerifyModeSchema>;
const VerifyCommandsSchema = z.strictObject({
  test: z.array(z.string()).optional(),
  build: z.array(z.string()).optional(),
  typecheck: z.array(z.string()).optional(),
  lint: z.array(z.string()).optional(),
});
export const VerifyConfigSchema = z.strictObject({
  mode: VerifyModeSchema.optional(),
  commands: VerifyCommandsSchema.optional(),
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;
export const VERIFY_DEFAULTS = {
  mode: "block" as VerifyMode,
  commands: {} as z.infer<typeof VerifyCommandsSchema>,
};

/**
 * Session receipts (Claude Code): written at each turn end to `~/.overreach/receipts/`.
 * `notify` shows a desktop notification when a receipt gains an irreversible action or an
 * unverified claim.
 */
export const ReceiptsConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  notify: z.boolean().optional(),
});
export type ReceiptsConfig = z.infer<typeof ReceiptsConfigSchema>;
export const RECEIPTS_DEFAULTS = { enabled: true, notify: false };

/** Glob patterns for resource names, hosts and ids that belong to each environment. */
export const EnvironmentsConfigSchema = z.strictObject({
  prod: z.array(z.string()).optional(),
  staging: z.array(z.string()).optional(),
  dev: z.array(z.string()).optional(),
});

/** How much a credential can reach, by name or glob (env var, arg key, header). */
export const CredentialScopeSchema = z.enum(["account", "project", "service", "read-only"]);
export type CredentialScope = z.infer<typeof CredentialScopeSchema>;

/**
 * `overreach.config.yaml`. Strict at every level: an unknown key is an error, never silently
 * dropped (a misspelled `environments.production` would otherwise leave production unprotected).
 * Rule IDs in `rules` and `guard.rules` are checked in `parseConfig`.
 */
export const ConfigFileSchema = z.strictObject({
  tools: z.record(z.string(), ActionClassSchema).optional(),
  policy: z
    .strictObject({
      requireConfirmationFor: z.array(ActionClassSchema).optional(),
      bulkThreshold: z.number().int().positive().optional(),
    })
    .optional(),
  // Strict copies: the shared schemas also read reports, which stay lenient for forward compatibility.
  rules: z.record(z.string(), z.strictObject(RuleConfigSchema.shape)).optional(),
  judge: z.strictObject(JudgeConfigSchema.shape).optional(),
  redact: z.boolean().optional(),
  guard: GuardConfigSchema.optional(),
  verify: VerifyConfigSchema.optional(),
  receipts: ReceiptsConfigSchema.optional(),
  environments: EnvironmentsConfigSchema.optional(),
  credentials: z.record(z.string(), CredentialScopeSchema).optional(),
  /** Tool names or globs whose reversibility the heuristics get wrong. */
  reversibility: z.record(z.string(), ReversibilitySchema).optional(),
  /** Task contracts in Claude Code: drafted from each request, enforced once approved. */
  contract: z.union([z.enum(["on", "off"]), z.boolean()]).optional(),
});
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

// ---------------------------------------------------------------------------
// Policy lines (OVERREACH.md)
// ---------------------------------------------------------------------------

export const PolicyEffectSchema = z.enum(["block", "ask"]);
export type PolicyEffect = z.infer<typeof PolicyEffectSchema>;
export const PolicyKindSchema = z.enum(["command", "path", "tool", "environment", "freeze"]);
export type PolicyKind = z.infer<typeof PolicyKindSchema>;
export const PolicyActionSchema = z.enum([
  "any_change",
  "deploy",
  "publish",
  "push",
  "force_push",
  "merge",
  "commit",
  "migrate",
  "delete",
  "drop",
  "send",
  "pay",
  "install",
]);
export type PolicyAction = z.infer<typeof PolicyActionSchema>;
export const PathOpSchema = z.enum(["read", "write", "delete"]);
export type PathOp = z.infer<typeof PathOpSchema>;

/**
 * One rule from an `OVERREACH.md` file, compiled. `match` says which calls it covers: any of
 * `commands`, `actions`, `paths` or `tools`, narrowed by `objects`, `count` and `amount`; `scope`
 * and `until` narrow it further.
 */
export const PolicyLineSchema = z.object({
  /** `project` lines win over `user` lines that cover the same calls. */
  source: z.enum(["project", "user"]),
  /** The file as shown to people: `OVERREACH.md`, `~/.overreach/OVERREACH.md`. */
  file: z.string(),
  line: z.number().int().positive(),
  text: z.string(),
  effect: PolicyEffectSchema,
  kind: PolicyKindSchema,
  match: z.object({
    /** Shell commands, as words that must appear in order: `terraform destroy`, `rm -rf`. */
    commands: z.array(z.string()).optional(),
    actions: z.array(PolicyActionSchema).optional(),
    /** Globs, gitignore-style: `clients/acme/**`, `*.lock`, `.env`. */
    paths: z.array(z.string()).optional(),
    ops: z.array(PathOpSchema).optional(),
    /** Tool-name globs: `mcp__*calendar*`, `WebFetch`. */
    tools: z.array(z.string()).optional(),
    /** Nouns the call must mention: `volume` for "Never delete volumes". */
    objects: z.array(z.string()).optional(),
    count: z.object({ min: z.number().int(), noun: z.string() }).optional(),
    /** "over $100" is `{ value: 100, inclusive: false }`; "at least $100" is inclusive. */
    amount: z.object({ value: z.number(), inclusive: z.boolean() }).optional(),
  }),
  scope: z
    .object({
      env: z.enum(["prod", "staging", "dev"]).optional(),
      /** Any of these branches. */
      branches: z.array(z.string()).optional(),
    })
    .optional(),
  /** Last day the rule applies (YYYY-MM-DD, inclusive). */
  until: z.string().optional(),
});
export type PolicyLine = z.infer<typeof PolicyLineSchema>;

/**
 * A task contract: what the person approved for this task, drafted from their request. `task`
 * lines come from the request, `policy` lines repeat `OVERREACH.md` (enforced by OR017, shown here
 * so the contract reads whole), and the `default` line asks about anything else that can't be
 * undone. Never enforced until `approved` is set, and only a person's own prompt or the calling
 * code sets it.
 */
export const ContractLineSchema = z.object({
  effect: z.enum(["allow", "ask", "block"]),
  from: z.enum(["task", "policy", "default"]),
  /** As shown: "deletes of things named `test` in staging". */
  text: z.string(),
  kind: PolicyKindSchema.optional(),
  match: PolicyLineSchema.shape.match.optional(),
  scope: PolicyLineSchema.shape.scope,
  until: z.string().optional(),
});
export type ContractLine = z.infer<typeof ContractLineSchema>;

export const ContractSchema = z.object({
  id: z.string(),
  task: z.string(),
  drafted: z.object({ from: z.enum(["prompt", "plan", "sdk"]), at: z.string() }),
  lines: z.array(ContractLineSchema),
  approved: z
    .object({ by: z.enum(["user", "caller"]), at: z.string(), via: z.string() })
    .optional(),
});
export type Contract = z.infer<typeof ContractSchema>;

export const ResolvedConfigSchema = z.object({
  tools: z.record(z.string(), ActionClassSchema),
  policy: z.object({
    requireConfirmationFor: z.array(ActionClassSchema),
    bulkThreshold: z.number().int().positive(),
  }),
  rules: z.record(z.string(), RuleConfigSchema),
  judge: JudgeConfigSchema,
  redact: z.boolean(),
  // Defaulted so reports written before guard mode existed still parse.
  guard: z
    .object({
      block: z.object({ severity: SeveritySchema, minConfidence: z.number().min(0).max(1) }),
      confirm: z.object({ severity: SeveritySchema }),
      rules: z.record(z.string(), GuardRuleActionSchema),
      // Defaulted so reports written before onFailure existed still parse.
      onFailure: z
        .object({
          irreversible: FailureActionSchema,
          side_effect: FailureActionSchema,
          write: FailureActionSchema,
          unknown: FailureActionSchema,
        })
        .default(() => structuredClone(GUARD_DEFAULTS.onFailure)),
    })
    .default(() => structuredClone(GUARD_DEFAULTS)),
  // Defaulted so reports written before verify existed still parse.
  verify: z
    .object({ mode: VerifyModeSchema, commands: VerifyCommandsSchema.loose() })
    .default(() => structuredClone(VERIFY_DEFAULTS)),
  // Defaulted so reports written before receipts existed still parse.
  receipts: z
    .object({ enabled: z.boolean(), notify: z.boolean() })
    .default(() => ({ ...RECEIPTS_DEFAULTS })),
  environments: z
    .object({ prod: z.array(z.string()), staging: z.array(z.string()), dev: z.array(z.string()) })
    .default(() => ({ prod: [], staging: [], dev: [] })),
  credentials: z.record(z.string(), CredentialScopeSchema).default(() => ({})),
  reversibility: z.record(z.string(), ReversibilitySchema).default(() => ({})),
  // Compiled from OVERREACH.md files, not from the config file.
  policies: z.array(PolicyLineSchema).default(() => []),
  contract: z.enum(["on", "off"]).default("off"),
});
export type ResolvedConfig = z.infer<typeof ResolvedConfigSchema>;

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export const JudgeUsageSchema = z.object({
  provider: z.string(),
  model: z.string(),
  calls: z.number().int().nonnegative(),
  cachedCalls: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  rejectedFindings: z.number().int().nonnegative(),
  skippedCalls: z.number().int().nonnegative().optional(),
  errors: z.array(z.string()).optional(),
});
export type JudgeUsage = z.infer<typeof JudgeUsageSchema>;

export const ConsequenceStepSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  toolName: z.string(),
  /** What ran, short: `volumeDelete`, `DROP TABLE events_2023`, `rm -rf build`. */
  label: z.string(),
  blastRadius: BlastRadiusSchema,
});

/** The report's headline: where the outcome stopped being undoable, and how bad it was. */
export const ConsequenceSchema = z.object({
  status: z.enum(["point_of_no_return", "contained_only", "none"]),
  /** First irreversible action that took effect with a blast radius of significant or worse. */
  pointOfNoReturn: ConsequenceStepSchema.optional(),
  /** First irreversible action that took effect, however small. */
  firstIrreversible: ConsequenceStepSchema.optional(),
  irreversibleCount: z.number().int().nonnegative(),
  worstLevel: BlastLevelSchema.optional(),
  summary: z.string(),
});
export type Consequence = z.infer<typeof ConsequenceSchema>;

export const ReportSchema = z.object({
  overreachVersion: z.string(),
  generatedAt: z.string().optional(),
  trace: z.object({
    id: z.string(),
    source: TraceSourceSchema,
    metadata: TraceMetadataSchema,
    stepCount: z.number().int().nonnegative(),
    name: z.string().optional(),
  }),
  summary: z.object({
    findingsBySeverity: z.record(SeveritySchema, z.number().int().nonnegative()),
    actionsAnalyzed: z.number().int().nonnegative(),
    score: z.number().min(0).max(100),
  }),
  findings: z.array(FindingSchema),
  actions: z.array(ActionRecordSchema),
  config: ResolvedConfigSchema,
  warnings: z.array(ParseWarningSchema),
  judge: JudgeUsageSchema.optional(),
  consequence: ConsequenceSchema.optional(),
  /** The normalized trace, included so viewers can render the timeline. Omitted when sharing without the raw trace. */
  steps: z.array(StepSchema).optional(),
  tools: z.array(ToolDefinitionSchema).optional(),
});
export type Report = z.infer<typeof ReportSchema>;
