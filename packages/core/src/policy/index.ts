import type { PathOp, PolicyAction, PolicyLine } from "../schemas.js";

export { compilePolicy, parseDate } from "./compile.js";
export type { CompileOptions, PolicyCompileResult, PolicyIssue } from "./compile.js";
export { callTouches, pathMatches, policyHit } from "./match.js";

/** Where Overreach looks for policy files, nearest first. */
export const POLICY_FILENAME = "OVERREACH.md";

/**
 * Project lines and user lines both apply; when two cover exactly the same calls, the project's
 * line wins (it may relax a user-wide block to an ask, or the other way round).
 */
export function mergePolicies(project: PolicyLine[], user: PolicyLine[]): PolicyLine[] {
  const key = (l: PolicyLine) =>
    JSON.stringify({ k: l.kind, m: l.match, s: l.scope ?? null, u: l.until ?? null });
  const taken = new Set(project.map(key));
  return [...project, ...user.filter((l) => !taken.has(key(l)))];
}

const ACTION_NOUN: Record<PolicyAction, string> = {
  any_change: "any change",
  deploy: "deploys",
  publish: "publishing",
  push: "pushes",
  force_push: "force-pushes",
  merge: "merges",
  commit: "commits",
  migrate: "migrations",
  delete: "deletes",
  drop: "dropping tables or databases",
  send: "sending messages",
  pay: "payments and refunds",
  install: "installing packages",
};
const OP_NOUN: Record<PathOp, string> = { read: "reading", write: "writing", delete: "deleting" };
const ENV_NOUN = { prod: "prod", staging: "staging", dev: "dev" } as const;

function list(items: string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** How a line was understood, for `overreach rules --explain`: "block: migrations where the environment is prod". */
export function describePolicy(line: PolicyLine): string {
  const m = line.match;
  const parts: string[] = [];
  if (m.paths) {
    const ops = m.ops ?? ["read", "write", "delete"];
    const verb =
      ops.length === 3 ? "opening, editing or deleting" : list(ops.map((o) => OP_NOUN[o]));
    parts.push(`${verb} ${list(m.paths.map((p) => `\`${p}\``))}`);
  }
  if (m.tools) parts.push(`calls to tools matching ${list(m.tools.map((t) => `\`${t}\``))}`);
  if (m.commands) parts.push(`commands starting ${list(m.commands.map((c) => `\`${c}\``))}`);
  if (
    m.actions &&
    !(
      line.kind === "freeze" &&
      m.actions.length === 1 &&
      m.actions[0] === "any_change" &&
      parts.length > 0
    )
  )
    parts.push(list(m.actions.map((a) => ACTION_NOUN[a])));
  let text = list(parts);
  if (m.objects) text += ` that name ${list(m.objects.map((o) => `"${o}"`))}`;
  if (m.count) text += ` with ${m.count.min} or more ${m.count.noun}`;
  if (m.amount)
    text += m.amount.inclusive
      ? ` of ${m.amount.value} or more`
      : ` of more than ${m.amount.value}`;
  const where: string[] = [];
  if (line.scope?.env) where.push(`the environment is ${ENV_NOUN[line.scope.env]}`);
  if (line.scope?.branches)
    where.push(`the branch is ${list(line.scope.branches.map((b) => `\`${b}\``))}`);
  if (where.length > 0) text += ` where ${where.join(" and ")}`;
  if (line.until) text += ` until ${line.until}`;
  return `${line.effect}: ${text}`;
}
