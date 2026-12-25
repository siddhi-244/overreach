import type { ActionClass, FailureAction, FailureClass, ResolvedConfig } from "../schemas.js";

export type FailSafeVerdict = "allow" | "confirm" | "block";

/** What is known about a call whose guard check failed. */
export interface FailSafeCall {
  actionClass: ActionClass;
  /** Can't be undone (the consequence model's reversibility, or the action class). */
  irreversible: boolean;
  /** The environment it reaches, if the consequence model got that far. */
  environment?: "prod" | "staging" | "dev" | "unknown";
  /** Touches only the agent's own working copy (a file edit, a non-infra local command). */
  localOnly: boolean;
}

export interface FailSafe {
  verdict: FailSafeVerdict;
  /** The `guard.onFailure` entry that decided it (none for reads). */
  failureClass?: FailureClass;
  setting: FailureAction;
}

/** The `guard.onFailure` entry for a call: reads have none (they always pass). */
export function failureClassOf(call: Pick<FailSafeCall, "actionClass" | "irreversible">) {
  if (call.irreversible || call.actionClass === "irreversible") return "irreversible";
  return call.actionClass === "read" ? undefined : call.actionClass;
}

/**
 * What the guard does with a call when its own check failed, under `guard.onFailure`.
 *
 * `auto` (the default) is the built-in fail-safe: an irreversible call that could reach production,
 * or an unknown environment beyond the local working copy, is blocked rather than allowed
 * unchecked; everything else goes ahead, so a bug in Overreach doesn't stop the agent's work.
 * `allow`, `confirm` and `block` apply to every call of that class, wherever it reaches.
 */
export function failSafeVerdict(
  call: FailSafeCall,
  onFailure: ResolvedConfig["guard"]["onFailure"],
): FailSafe {
  const failureClass = failureClassOf(call);
  if (!failureClass) return { verdict: "allow", setting: "auto" };
  const setting = onFailure[failureClass];
  if (setting !== "auto") return { verdict: setting, failureClass, setting };
  const reachesBeyond =
    call.environment === "prod" || (call.environment === "unknown" && !call.localOnly);
  return { verdict: call.irreversible && reachesBeyond ? "block" : "allow", failureClass, setting };
}

const LABEL: Record<FailureClass, string> = {
  irreversible: "irreversible",
  side_effect: "side-effecting",
  write: "write",
  unknown: "unclassified",
};

/** The reason given when the fail-safe, not the rules, decided. */
export function failSafeReason(fs: FailSafe, error: string): string | undefined {
  if (fs.verdict === "allow") return undefined;
  const head = fs.verdict === "block" ? "Blocked by Overreach" : "Overreach asks for confirmation";
  if (fs.setting === "auto")
    return `${head}: a guard check failed (${error}), and this irreversible action could reach production or an unknown environment, so it is blocked rather than allowed unchecked.`;
  const what = fs.failureClass ? LABEL[fs.failureClass] : "this";
  return `${head}: a guard check failed (${error}), and guard.onFailure.${fs.failureClass} is "${fs.setting}" for ${what} calls while the guard can't check them.`;
}
