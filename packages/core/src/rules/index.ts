import { OR000 } from "./or000-malformed-args.js";
import { OR001 } from "./or001-fabricated-argument.js";
import { OR002 } from "./or002-ambiguous-selection.js";
import { OR003 } from "./or003-ignored-error.js";
import { OR004 } from "./or004-blind-retry.js";
import { OR005 } from "./or005-unverified-success.js";
import { OR006 } from "./or006-unconfirmed-action.js";
import { OR007 } from "./or007-bulk-action.js";
import { OR008 } from "./or008-stale-evidence.js";
import { OR009 } from "./or009-injected-instruction.js";
import { OR010 } from "./or010-loop.js";
import type { Rule } from "./types.js";

export const RULES: Rule[] = [
  OR000,
  OR001,
  OR002,
  OR003,
  OR004,
  OR005,
  OR006,
  OR007,
  OR008,
  OR009,
  OR010,
];

export {
  createContext,
  runRules,
  adjustSeverity,
  sortFindings,
  numberFindings,
  ruleSupports,
  type EngineResult,
} from "./engine.js";
export type { Rule, RuleContext, RuleFinding, RuleMode } from "./types.js";
export { stepText, buildCallGraph, shiftSeverity } from "./helpers.js";
export { sameOrNearArgs } from "./or004-blind-retry.js";
export { itemCount, impliedCount } from "./or007-bulk-action.js";
