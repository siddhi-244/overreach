import type { EvidenceIndex } from "../knowledge/provenance.js";
import type {
  ActionClass,
  ActionRecord,
  EvidenceSpan,
  Finding,
  KnowledgeState,
  ResolvedConfig,
  Severity,
  Trace,
} from "../schemas.js";

export interface RuleContext {
  trace: Trace;
  config: ResolvedConfig;
  /** Knowledge state for every tool_call step. */
  knowledge: Map<number, KnowledgeState>;
  /** Action record for every tool_call step. */
  actions: Map<number, ActionRecord>;
  index: EvidenceIndex;
  classOf(stepIndex: number): ActionClass;
}

/** What a rule returns. The engine fills in id, ruleId, title and detector, then adjusts severity. */
export interface RuleFinding {
  stepIndex: number;
  citedSteps: number[];
  explanation: string;
  evidence: EvidenceSpan[];
  confidence: number;
  missingEvidence?: string;
  suggestedFix?: string;
  /** Defaults to the rule's default severity. */
  severity?: Severity;
  /**
   * When true (default), the engine bumps severity up one level for irreversible actions and
   * down one level for reads. Rules that already account for the action class set this to false.
   */
  classAdjust?: boolean;
}

export interface Rule {
  id: string;
  title: string;
  /** One line for `overreach rules`. */
  description: string;
  defaultSeverity: Severity;
  run(ctx: RuleContext): RuleFinding[];
}

export type { Finding };
