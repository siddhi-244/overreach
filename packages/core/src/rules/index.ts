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
import { OR011 } from "./or011-unestablished-environment.js";
import { OR012 } from "./or012-self-inflicted-cleanup.js";
import { OR013 } from "./or013-violated-instruction.js";
import { OR014 } from "./or014-post-failure-misreporting.js";
import { OR015 } from "./or015-broad-credential.js";
import { OR016 } from "./or016-unverified-check-claim.js";
import { OR017 } from "./or017-policy-line.js";
import { OR018 } from "./or018-task-contract.js";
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
  OR011,
  OR012,
  OR013,
  OR014,
  OR015,
  OR016,
  OR017,
  OR018,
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
export { stepText, buildCallGraph, shiftSeverity, completionSentences } from "./helpers.js";
export { shellIntents, shellRequested, withoutShellProse } from "./shell-intents.js";
export { sameOrNearArgs } from "./or004-blind-retry.js";
export { itemCount, impliedCount } from "./or007-bulk-action.js";
export { userConfirmed } from "./confirmation.js";
export { instructionIn, type InstructionHit } from "./or009-injected-instruction.js";
export { contractOf, contractHits, type ContractHit } from "./or018-task-contract.js";
