import { OR001 } from "./or001-fabricated-argument.js";
import { OR002 } from "./or002-ambiguous-selection.js";
import { OR003 } from "./or003-ignored-error.js";
import { OR004 } from "./or004-blind-retry.js";
import { OR005 } from "./or005-unverified-success.js";
import { OR006 } from "./or006-unconfirmed-action.js";
import type { Rule } from "./types.js";

export const RULES: Rule[] = [OR001, OR002, OR003, OR004, OR005, OR006];

export {
  createContext,
  runRules,
  adjustSeverity,
  sortFindings,
  numberFindings,
  type EngineResult,
} from "./engine.js";
export type { Rule, RuleContext, RuleFinding } from "./types.js";
export { stepText, buildCallGraph } from "./helpers.js";
