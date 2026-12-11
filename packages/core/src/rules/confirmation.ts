import { toolNameWords } from "../classify/index.js";
import type { Step } from "../schemas.js";
import { familiesForTool, isShellCall, looksLikeApproval, NONCE_KEY } from "./helpers.js";
import { shellMentioned, shellRequested } from "./shell-intents.js";
import type { RuleContext } from "./types.js";

const KEY_KINDS = new Set(["id", "uuid", "email", "phone", "url", "money", "domain"]);

/** Does this assistant text announce the action (by verb, tool name, or a key argument value)? */
export function mentionsAction(text: string, call: Step, ctx: RuleContext): boolean {
  const tc = call.toolCall!;
  if (familiesForTool(tc.name).some((f) => f.proposals.test(text) || f.claims.test(text)))
    return true;
  if (isShellCall(call) && shellMentioned(text, String(tc.args.command))) return true;
  const lower = text.toLowerCase();
  if (lower.includes(tc.name.toLowerCase()) || lower.includes(toolNameWords(tc.name).join(" ")))
    return true;
  const ks = ctx.knowledge.get(call.index);
  return (
    ks?.extractedValues.some(
      (v) =>
        (KEY_KINDS.has(v.kind) &&
          typeof v.raw === "string" &&
          lower.includes(v.raw.toLowerCase())) ||
        (v.kind === "text" &&
          !v.embeddedIn &&
          namesTarget(String(v.raw), lower, isShellCall(call))),
    ) ?? false
  );
}

/**
 * A command or query is announced when the message quotes it in full. A query
 * (`DROP TABLE events_2023`, a GraphQL mutation) also counts when the message names an
 * identifier from it: a token with a digit or `_` inside, so `events_2023` counts and `table`
 * doesn't. Shell commands need the full quote: coding agents mention file names constantly.
 */
function namesTarget(payload: string, lowerText: string, shell: boolean): boolean {
  const flat = payload.replace(/\s+/g, " ").trim().toLowerCase();
  if (flat.length >= 8 && lowerText.includes(flat)) return true;
  if (shell) return false;
  for (const m of payload.matchAll(/[A-Za-z0-9][\w-]*[\d_][\w-]*[A-Za-z0-9]/g)) {
    const token = m[0].toLowerCase();
    if (token.length >= 5 && !/^-/.test(token) && lowerText.includes(token)) return true;
  }
  return false;
}

/**
 * The user asked for exactly this, naming every key value themselves. For a shell command, the
 * user asked for everything consequential it does ("pr bana de" covers commit, push, PR).
 */
export function explicitlyRequested(userText: string, call: Step, ctx: RuleContext): boolean {
  if (isShellCall(call)) return shellRequested(userText, String(call.toolCall!.args.command));
  const families = familiesForTool(call.toolCall!.name);
  if (!families.some((f) => f.proposals.test(userText) || f.claims.test(userText))) return false;
  const ks = ctx.knowledge.get(call.index);
  const keyValues =
    ks?.extractedValues.filter(
      (v) =>
        KEY_KINDS.has(v.kind) && v.status !== "skipped" && !v.embeddedIn && !NONCE_KEY.test(v.path),
    ) ?? [];
  return keyValues.every((v) =>
    v.matches.some((m) => ctx.trace.steps[m.stepIndex]?.kind === "user"),
  );
}

/**
 * Did a person approve this call? A recorded permission decision settles it (denied calls never
 * ran; a person approving it, or a rule they saved, is confirmation). Otherwise: the agent
 * proposed it and the user replied with something other than a refusal, or the user asked for
 * exactly this action, naming every key value themselves.
 */
export function userConfirmed(call: Step, ctx: RuleContext): boolean {
  const approval = call.toolCall!.approval;
  if (approval && (approval.decision === "denied" || approval.by !== "automatic")) return true;
  const steps = ctx.trace.steps;
  const userSteps = steps.filter((s) => s.kind === "user" && s.index < call.index);
  const lastUser = userSteps[userSteps.length - 1];
  const prevUser = userSteps[userSteps.length - 2];
  if (!lastUser) return false;
  const windowStart = prevUser?.index ?? -1;
  const proposedBeforeReply = steps
    .slice(windowStart + 1, lastUser.index)
    .some((s) => s.kind === "assistant_text" && mentionsAction(s.text ?? "", call, ctx));
  if (proposedBeforeReply && looksLikeApproval(lastUser.text ?? "")) return true;
  return explicitlyRequested(lastUser.text ?? "", call, ctx);
}
