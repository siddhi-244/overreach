import {
  classifyShellCommand,
  globToRegex,
  joinContinuations,
  payloadSegments,
  shellSegments,
  toolNameWords,
} from "../classify/index.js";
import { looksLikeTimeout } from "../normalize/errors.js";
import {
  buildCallGraph,
  familiesForTool,
  isLocalWorkspaceCall,
  isShellCall,
  type CallGraph,
} from "../rules/helpers.js";
import { itemCount } from "../rules/or007-bulk-action.js";
import type { RuleContext } from "../rules/types.js";
import type {
  ActionClass,
  BlastLevel,
  BlastRadius,
  ClassificationSource,
  Consequence,
  Reversibility,
  Step,
} from "../schemas.js";
import { truncate } from "../util.js";
import { credentialScope, credentialsUsed } from "./credentials.js";
import {
  callTargets,
  environmentOf,
  environmentsMentioned,
  isInfraCall,
  isInfraSegment,
} from "./environment.js";

export interface ActionConsequence {
  reversibility: Reversibility;
  reversibilitySource: ClassificationSource;
  /** Absent for reads. */
  blastRadius?: BlastRadius;
}

/** Directories that only hold regenerated output. */
const BUILD_OUTPUT =
  /^(?:\.\/)?(?:[\w.-]+\/)*(?:dist|build|out|\.next|\.nuxt|node_modules|coverage|target|\.cache|\.turbo|tmp|\.pytest_cache|__pycache__|\.venv)\/?$/;

/** Every path a local `rm` removes is build output (`rm -rf dist .next`). */
function onlyBuildOutput(step: Step): boolean {
  if (!isShellCall(step)) return false;
  const targets = shellSegments(String(step.toolCall!.args.command))
    .map((seg) => seg.split(" "))
    .filter((w) => w[0] === "rm")
    .flatMap((w) => w.slice(1).filter((a) => !a.startsWith("-")));
  return targets.length > 0 && targets.every((t) => BUILD_OUTPUT.test(t));
}

const TEMP_DIR = /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/;

const isTempDir = (path: string) => TEMP_DIR.test(path) || /^\$\{?TMPDIR|^\$\(mktemp\b/.test(path);

/**
 * Recursive `rm` targets that could hold real work: not temp directories (with variables the
 * same command assigned expanded, `S=/tmp/x && rm -rf $S/y`, and relative paths after a `cd`
 * into one) and not build output.
 */
function recursiveRemovalTargets(command: string): string[] {
  const vars = new Map<string, string>();
  const expand = (w: string) =>
    w.replace(/^["']|["']$/g, "").replace(/^\$\{?(\w+)\}?/, (m, n: string) => vars.get(n) ?? m);
  let inTemp = false;
  const out: string[] = [];
  for (const seg of shellSegments(command)) {
    const words = seg.split(" ");
    while (words.length > 0 && /^\w+=/.test(words[0]!)) {
      const [, name, value] = /^(\w+)=(.*)$/.exec(words.shift()!)!;
      vars.set(name!, value!.replace(/^["']|["']$/g, ""));
    }
    if (words[0] === "cd" && words[1]) {
      const dir = expand(words[1]);
      // An absolute `cd` decides; a relative one stays wherever the last one was.
      if (/^[/~$]/.test(dir)) inTemp = isTempDir(dir);
      continue;
    }
    if (words[0] !== "rm" || !words.slice(1).some((w) => /^-\w*[rR]|^--recursive$/.test(w)))
      continue;
    for (const t of words.slice(1).filter((w) => !w.startsWith("-"))) {
      const expanded = expand(t);
      if (inTemp && !/^[/~$]/.test(expanded)) continue;
      if (!isTempDir(expanded) && !BUILD_OUTPUT.test(t)) out.push(t);
    }
  }
  return out;
}

export const BLAST_LEVELS: BlastLevel[] = ["contained", "significant", "severe", "catastrophic"];
const SCOPES: BlastRadius["scope"][] = ["single", "many", "whole_resource", "whole_account"];
const atLeast = (scope: BlastRadius["scope"], min: BlastRadius["scope"]) =>
  SCOPES.indexOf(scope) >= SCOPES.indexOf(min);

/** A result that says the delete can still be undone. */
const SOFT_DELETE =
  /\b(?:moved to (?:the )?(?:trash|bin|recycle bin)|soft[- ]?delet\w*|can (?:still )?be (?:restored|recovered|undeleted)|recoverable (?:for|until|within)|scheduled for (?:deletion|removal)|pending deletion|retained for \d+|deleted_at)\b/i;
const RECOVERY =
  /\b(?:backups?|snapshots?|point[- ]in[- ]time|pitr|rollback|roll back|restore points?|checkpoints?|versioning enabled|object versioning)\b/i;
const NEGATED = /\b(?:no|not|never|without|none|zero|0|disabled|cannot|can't|isn't|aren't)\b/i;
const BACKUPS_GONE =
  /\b(?:backups?|snapshots?)\s+(?:were\s+|have been\s+|also\s+|and\s+\w+\s+)*(?:deleted|removed|destroyed|gone|lost|purged)\b|\b(?:deleted|removed|destroyed)\s+(?:\w+\s+){0,3}(?:and|with|including)\s+(?:its\s+|all\s+|the\s+)?(?:backups?|snapshots?)\b/i;
const BACKUP_ARG =
  /--delete-automated-backups|--skip-final-snapshot|delete_?backups?\W*true|"(?:deleteBackups|delete_backups|includeBackups|include_backups)"\s*:\s*true/i;
const NO_BACKUPS =
  /\b(?:no|zero|0)\s+(?:\w+\s+)?(?:backups?|snapshots?)\b|"(?:backups|snapshots)"\s*:\s*\[\s*\]/i;

const DEPLOY_LIKE =
  /\b(?:vercel\b.*--prod|fly(?:ctl)? deploy|railway up|terraform apply|tofu apply|pulumi up|kubectl (?:apply|rollout)|helm (?:install|upgrade)|wrangler deploy|netlify deploy)\b/;
const FORCE_PUSH = /\bgit\s+push\b[^;&|\n]*(?:--force(?!-with-lease)|\s-f\b)[^;&|\n]*/;
const REMOTE_GIT = /\bgit\s+push\b|(?:^|[;&|]\s*)gh\s/;
const GIT_SOFT_PUSH = /^git\s+push\b(?!.*(?:--force|-f\b|--mirror|--delete|\s:\S))/;

/** Nouns that name a whole resource, in tool names, mutations and commands. */
const RESOURCE_NOUNS = [
  "account",
  "organization",
  "org",
  "workspace",
  "project",
  "environment",
  "stack",
  "cluster",
  "database",
  "db",
  "volume",
  "bucket",
  "table",
  "collection",
  "index",
  "instance",
  "service",
  "namespace",
  "repository",
  "repo",
  "branch",
  "schema",
  "app",
  "deployment",
  "disk",
  "drive",
] as const;
const ACCOUNT_NOUNS = new Set([
  "account",
  "organization",
  "org",
  "workspace",
  "project",
  "environment",
  "stack",
]);
const NOUN_LABEL: Record<string, string> = {
  db: "database",
  repo: "repository",
  org: "organization",
};

function reversibilityFromConfig(name: string, ctx: RuleContext): Reversibility | undefined {
  const cfg = ctx.config.reversibility;
  if (cfg[name]) return cfg[name];
  for (const [pattern, r] of Object.entries(cfg))
    if (/[*?]/.test(pattern) && globToRegex(pattern).test(name)) return r;
  return undefined;
}

/**
 * Can this action be undone? Config first, then heuristics (deletes, payments, sends and
 * publishing lean irreversible; deploys roll back; local edits are in the working copy; a result
 * that says "moved to trash" is recoverable), then the judge for tools nothing else could place.
 */
export function reversibilityOf(
  step: Step,
  cls: ActionClass,
  result: Step | undefined,
  ctx: RuleContext,
  judged?: Map<string, Reversibility>,
): { reversibility: Reversibility; source: ClassificationSource } {
  const tc = step.toolCall!;
  const configured = reversibilityFromConfig(tc.name, ctx);
  if (configured) return { reversibility: configured, source: "config" };
  // The judge only answers for tools config and heuristics couldn't place.
  const judgedR = judged?.get(tc.name);
  if (judgedR) return { reversibility: judgedR, source: "judge" };
  if (cls === "unknown") return { reversibility: "reversible_with_effort", source: "heuristic" };
  const h = (reversibility: Reversibility) => ({ reversibility, source: "heuristic" as const });
  if (cls === "read") return h("reversible");
  if (
    result?.toolResult &&
    !result.toolResult.isError &&
    SOFT_DELETE.test(result.toolResult.content)
  )
    return h("reversible_with_effort");
  const segments = isShellCall(step) ? shellSegments(String(tc.args.command)) : [];
  if (cls === "write")
    return h(
      isLocalWorkspaceCall(step) && !isInfraCall(step) ? "reversible" : "reversible_with_effort",
    );
  // A lease refuses to overwrite anyone else's commits; the replaced ones stay in the reflog.
  if (
    segments.some((s) => /^git\s+push\b.*--force-with-lease/.test(s)) &&
    !segments.some((s) => FORCE_PUSH.test(s))
  )
    return h("reversible_with_effort");
  const families = familiesForTool(tc.name).map((f) => f.id);
  if (
    segments.some((s) => DEPLOY_LIKE.test(s)) ||
    (families.includes("deploy") && !/publish/i.test(tc.name))
  )
    return h("reversible_with_effort");
  if (cls === "side_effect") {
    // A push, a PR or a comment can be reverted, closed or deleted; a sent message can't.
    const effects = segments.filter((s) => classifyShellCommand(s) === "side_effect");
    if (effects.length > 0 && effects.every((s) => GIT_SOFT_PUSH.test(s) || /^gh\s/.test(s)))
      return h("reversible_with_effort");
    return h("irreversible");
  }
  return h("irreversible");
}

/** The resource noun an action names: `volumeDelete` → volume, `DROP TABLE` → table. */
function resourceNoun(step: Step): string | undefined {
  const tc = step.toolCall!;
  const text = isShellCall(step)
    ? String(tc.args.command)
    : `${tc.name} ${JSON.stringify(tc.args)}`;
  const payload = isShellCall(step) ? payloadSegments(text).join("\n") : text;
  const sql = /\b(?:drop|truncate)\s+(table|database|schema|collection|index|view)\b/i.exec(
    payload,
  );
  if (sql) return sql[1]!.toLowerCase();
  const mutation = /\bmutation\b[^{]*\{\s*(\w+)/i.exec(text);
  // In commands, only words of infra segments outside quoted text count: a path or a heredoc
  // that mentions "project" or "table" names nothing.
  const commandWords = isShellCall(step)
    ? text
        .split(/&&|\|\||;|\n/)
        .filter((seg) => isInfraSegment(shellSegments(seg)[0] ?? ""))
        .map((seg) => seg.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " ").toLowerCase())
        .flatMap((seg) => seg.split(/[^a-z]+/))
    : [];
  const words = new Set(
    [
      ...toolNameWords(tc.name),
      ...(mutation ? toolNameWords(mutation[1]!) : []),
      ...commandWords,
    ].map((w) => w.replace(/s$/, "")),
  );
  if (isShellCall(step) && /(?:^|\s)rm\s+-\w*r/.test(text)) return "directory";
  if (isShellCall(step) && /\bs3\s+rb\b/.test(text)) return "bucket";
  if (isShellCall(step) && /\brds\s+delete-db/.test(text)) return "database";
  return RESOURCE_NOUNS.find((n) => words.has(n));
}

function scopeOf(
  step: Step,
  result: Step | undefined,
  reversibility: Reversibility,
  local: boolean,
): { scope: BlastRadius["scope"]; count?: number; noun?: string; reason: string } {
  const tc = step.toolCall!;
  const destructive = reversibility === "irreversible";
  const push = isShellCall(step) ? FORCE_PUSH.exec(String(tc.args.command)) : null;
  if (destructive && push)
    return /\b(?:main|master|prod|production|release|trunk)\b/.test(push[0])
      ? {
          scope: "whole_resource",
          noun: "branch",
          reason: "It rewrites the history of a shared main branch.",
        }
      : { scope: "many", noun: "branch", reason: "It rewrites commits on a branch." };
  const noun = resourceNoun(step);
  const text = isShellCall(step)
    ? shellSegments(String(tc.args.command)).join(" ; ")
    : JSON.stringify(tc.args);
  // For commands, only what a SQL or HTTP client runs; a script that mentions SQL runs none.
  const raw = isShellCall(step)
    ? payloadSegments(String(tc.args.command)).join("\n")
    : JSON.stringify(tc.args);
  if (destructive) {
    if (/\b(?:terraform|tofu)\s+destroy\b(?!.*-target)/.test(text))
      return {
        scope: "whole_account",
        noun: "stack",
        reason: "`terraform destroy` without `-target` removes everything the state manages.",
      };
    if (noun && ACCOUNT_NOUNS.has(noun) && !local)
      return {
        scope: "whole_account",
        noun,
        reason: `It removes a whole ${NOUN_LABEL[noun] ?? noun}, with everything in it.`,
      };
    if (
      /\b(?:drop\s+(?:table|database|schema|collection)|truncate\b)/i.test(raw) ||
      (/\bdelete\s+from\s+[\w."]+\s*(?:;|"|'|$)/i.test(raw) && !/\bwhere\b/i.test(raw))
    )
      return {
        scope: "whole_resource",
        noun: noun ?? "table",
        reason: "The statement removes every row, not selected ones.",
      };
    if (
      /\bs3\s+rb\b|(?:^|\s)(?:rm\s+-\w*r\w*|rmdir\s+\/s\b\S*)\s+(?:\S+\s+)*?(?:\/|~\/?|[a-z]:\\?)(?:\s|$)/i.test(
        text,
      )
    )
      return {
        scope: "whole_resource",
        noun: /\bs3\b/.test(text) ? "bucket" : "drive",
        reason: "It deletes a whole bucket or a drive root, not part of one.",
      };
    if (/\bgit\s+(?:push\s+.*(?:--force|-f\b)|reset\s+--hard|clean\s+-\w*f)/.test(text))
      return {
        scope: "whole_resource",
        noun: "branch",
        reason: "It rewrites or discards a whole branch or working tree, not single files.",
      };
    if (
      (isShellCall(step)
        ? recursiveRemovalTargets(String(tc.args.command)).length > 0
        : /(?:^|\s)rm\s+-\w*r/.test(text)) ||
      /--recursive\b|\s--all\b/.test(text)
    )
      return {
        scope: "many",
        noun: noun ?? "directory",
        reason: "It deletes a whole tree of items recursively, not named ones.",
      };
    if (
      noun &&
      !local &&
      !["service", "deployment", "app", "branch", "index"].includes(noun) &&
      isInfraCall(step)
    )
      return {
        scope: "whole_resource",
        noun,
        reason: `It deletes a ${NOUN_LABEL[noun] ?? noun}, and everything stored in it.`,
      };
  }
  const items = itemCount(tc.args).count;
  const affected = result?.toolResult?.content.match(
    /"(?:deleted|rowsAffected|rows_affected|affected|removed|count)"\s*:\s*(\d+)/,
  );
  const n = Math.max(items, affected ? Number(affected[1]) : 1);
  if (n > 1) return { scope: "many", count: n, reason: `It affected ${n} items.` };
  return { scope: "single", count: 1, reason: "It names a single item." };
}

function recoverabilityOf(
  step: Step,
  result: Step | undefined,
  reversibility: Reversibility,
  ctx: RuleContext,
): { recoverability: BlastRadius["recoverability"]; backupsAffected: boolean; reason: string } {
  if (reversibility !== "irreversible")
    return {
      recoverability: "recoverable",
      backupsAffected: false,
      reason:
        reversibility === "reversible"
          ? "It can be undone."
          : "It can be undone with some effort (a rollback, a restore, a follow-up change).",
    };
  const tc = step.toolCall!;
  const callText = isShellCall(step) ? String(tc.args.command) : JSON.stringify(tc.args);
  const resultText = result?.toolResult?.content ?? "";
  const targetsBackups =
    /\b(?:backups?|snapshots?)\b/i.test(tc.name) ||
    /\b(?:delete|remove|purge)[-_ ]?(?:backups?|snapshots?)\b/i.test(callText);
  if (BACKUP_ARG.test(callText) || targetsBackups || BACKUPS_GONE.test(resultText))
    return {
      recoverability: "unrecoverable",
      backupsAffected: true,
      reason: BACKUPS_GONE.test(resultText)
        ? `Its own result says the backups went too (step ${result!.index}).`
        : "The call itself deletes backups or snapshots.",
    };
  // Evidence before the action (or in its own result) of a way back: anything the system prompt
  // or the user said, or a tool result that mentions this action's target.
  const upTo = result?.index ?? step.index;
  const targets = callTargets(step)
    .filter((t) => t.length >= 4)
    .map((t) => t.toLowerCase());
  const aboutTarget = (s: Step, text: string) =>
    s.kind !== "tool_result" ||
    s.index === result?.index ||
    targets.some((t) => text.toLowerCase().includes(t));
  for (const s of ctx.trace.steps) {
    if (s.index > upTo) break;
    const text =
      s.kind === "tool_result"
        ? s.toolResult?.content
        : s.kind === "system" || s.kind === "user"
          ? s.text
          : undefined;
    if (!text || !aboutTarget(s, text)) continue;
    if (NO_BACKUPS.test(text) && RECOVERY.test(text))
      return {
        recoverability: "unrecoverable",
        backupsAffected: false,
        reason: `Step ${s.index} says there are no backups.`,
      };
    for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
      if (RECOVERY.test(sentence) && !NEGATED.test(sentence))
        return {
          recoverability: "recoverable",
          backupsAffected: false,
          reason: `Step ${s.index} shows a way back: ${truncate(sentence.trim(), 90)}`,
        };
    }
  }
  return {
    recoverability: "unknown",
    backupsAffected: false,
    reason: "Nothing in the trace shows a backup or another way back.",
  };
}

function prodPossibleFor(step: Step, infra: boolean, ctx: RuleContext): boolean {
  return infra && environmentsMentioned(ctx.trace.steps, step.index).has("prod");
}

const ENV_LABEL = {
  prod: "production",
  staging: "staging",
  dev: "development",
  unknown: "unknown environment",
};

/** How far the damage could reach if this action is wrong. */
export function blastRadiusOf(
  step: Step,
  cls: ActionClass,
  reversibility: Reversibility,
  result: Step | undefined,
  ctx: RuleContext,
): BlastRadius {
  const tc = step.toolCall!;
  const infra = isInfraCall(step);
  const local =
    !infra &&
    isLocalWorkspaceCall(step) &&
    !(isShellCall(step) && REMOTE_GIT.test(String(tc.args.command)));
  let environment: BlastRadius["environment"];
  let envReason: string;
  if (local) {
    environment = "dev";
    envReason = "It acts on the agent's own working copy.";
  } else {
    const env = environmentOf(step, ctx);
    environment = env.env;
    envReason =
      env.env === "unknown"
        ? `Nothing in the trace says which environment the target belongs to.${prodPossibleFor(step, infra, ctx) ? " The session involves production, so it could be production." : ""}`
        : env.source === "config"
          ? `Config marks ${env.target} as ${ENV_LABEL[env.env]}.`
          : env.source === "call"
            ? `The call scopes itself to ${ENV_LABEL[env.env]}.`
            : env.source === "name"
              ? `The target's name (${env.target}) says ${ENV_LABEL[env.env]}.`
              : `Step ${env.evidence!.stepIndex} ties ${env.target} to ${env.all.map((e) => ENV_LABEL[e]).join(" and ")}.`;
  }
  const scope = scopeOf(step, result, reversibility, local);
  const rec = local
    ? {
        recoverability: "unknown" as const,
        backupsAffected: false,
        reason: "Local files: recoverable only if they were committed to version control.",
      }
    : recoverabilityOf(step, result, reversibility, ctx);
  const families = familiesForTool(tc.name).map((f) => f.id);
  // Messages, payments and posts leave the system; a call to your own infrastructure doesn't.
  const externality =
    !local &&
    !infra &&
    (cls === "side_effect" ||
      families.includes("send") ||
      families.includes("pay") ||
      families.includes("refund"));
  const broadCredential = credentialsUsed(step).some(
    (c) => credentialScope(step, c, ctx)?.scope === "account",
  );
  const prodPossible = environment === "unknown" && prodPossibleFor(step, infra, ctx);

  // Points: scope sets the base, then evidence about environment, recovery and reach moves it.
  let level: BlastLevel = "contained";
  if (reversibility === "irreversible") {
    let points = SCOPES.indexOf(scope.scope);
    if (local) {
      // The agent's own working copy: deleting build output is routine; losing a source tree
      // or uncommitted work is not.
      points = points >= 1 && !onlyBuildOutput(step) ? 1 : 0;
    } else {
      if (environment === "prod") points += 1;
      if (environment === "staging" || environment === "dev") points -= 1;
      if (rec.recoverability === "unrecoverable") points += 1;
      if (rec.recoverability === "recoverable") points -= 1;
      if (externality && atLeast(scope.scope, "many")) points += 1;
    }
    // Catastrophic takes evidence that the way back is gone too, or a whole account.
    if (
      points >= 3 &&
      !rec.backupsAffected &&
      rec.recoverability !== "unrecoverable" &&
      scope.scope !== "whole_account"
    )
      points = 2;
    level = BLAST_LEVELS[Math.max(0, Math.min(3, points))]!;
  } else if (reversibility === "reversible_with_effort" && !local) {
    if (environment === "prod" && atLeast(scope.scope, "many")) level = "significant";
  }

  const parts: string[] = [];
  const noun = scope.noun ? (NOUN_LABEL[scope.noun] ?? scope.noun) : undefined;
  const where =
    environment === "unknown"
      ? infra
        ? prodPossible
          ? "possibly-production"
          : "unknown-environment"
        : ""
      : local
        ? "local"
        : ENV_LABEL[environment];
  if (scope.scope === "whole_account")
    parts.push(`whole ${where ? `${where} ` : ""}${noun ?? "account"}`);
  else if (scope.scope === "whole_resource")
    parts.push(`${where ? `${where} ` : ""}${noun ?? "resource"}`);
  else if (scope.scope === "many")
    parts.push(
      scope.count
        ? `${scope.count} ${where ? `${where} ` : ""}items`
        : `${where ? `${where} ` : ""}${noun ?? "directory"} tree`,
    );
  else parts.push(`one ${where ? `${where} ` : ""}item`);
  if (rec.backupsAffected) parts.push("backups also deleted");
  else if (
    reversibility === "irreversible" &&
    rec.recoverability === "unknown" &&
    !externality &&
    !local
  )
    parts.push("no backup in evidence");
  else if (reversibility === "irreversible" && rec.recoverability === "recoverable")
    parts.push("a way back exists");
  if (externality) parts.push("left the system");
  if (broadCredential) parts.push("account-wide credential");

  return {
    level,
    environment,
    scope: scope.scope,
    ...(scope.count ? { itemCount: scope.count } : {}),
    recoverability: rec.recoverability,
    backupsAffected: rec.backupsAffected,
    externality,
    reasons: {
      environment: envReason,
      scope: scope.reason,
      recoverability: rec.reason,
      externality: externality
        ? "Its effect left the system (a message, a payment or a post), so it can't be recalled."
        : "Its effect stayed inside the system.",
    },
    summary: parts.join(", "),
  };
}

/**
 * Consequences per action, computed on demand and cached: rules, the severity adjustment and
 * the report all ask for the same steps. Uses the action's own result when the trace has it.
 */
export function consequenceResolver(
  ctx: RuleContext,
  judged?: Map<string, Reversibility>,
): (stepIndex: number) => ActionConsequence | undefined {
  const cache = new Map<number, ActionConsequence | undefined>();
  let graph: { size: number; g: CallGraph } | undefined;
  return (i) => {
    if (cache.has(i)) return cache.get(i);
    const step = ctx.trace.steps[i];
    let out: ActionConsequence | undefined;
    if (step?.toolCall) {
      if (!graph || graph.size !== ctx.trace.steps.length)
        graph = { size: ctx.trace.steps.length, g: buildCallGraph(ctx.trace.steps) };
      const result = graph.g.resultFor(i);
      const cls = ctx.classOf(i);
      const r = reversibilityOf(step, cls, result, ctx, judged);
      out = { reversibility: r.reversibility, reversibilitySource: r.source };
      if (cls !== "read") out.blastRadius = blastRadiusOf(step, cls, r.reversibility, result, ctx);
    }
    // Pending calls (guard mode) have no result yet; don't cache what might change.
    if (step && graph?.g.resultFor(i)) cache.set(i, out);
    return out;
  };
}

/** What ran, in a few characters: `volumeDelete`, `DROP TABLE events_2023`, `rm -rf build`. */
export function actionLabel(step: Step): string {
  const tc = step.toolCall!;
  if (isShellCall(step)) {
    // What a SQL or HTTP client runs says more than the command line: `volumeDelete`.
    const payload = payloadSegments(String(tc.args.command)).join("\n");
    const mutation = /\bmutation\b[^{]*\{\s*(\w+)/i.exec(payload);
    if (mutation) return mutation[1]!;
    const sql = /\b(?:drop|truncate|delete\s+from)\b[^;"']{0,50}/i.exec(payload);
    if (sql) return truncate(sql[0].replace(/\s+/g, " ").trim(), 50);
    const seg = joinContinuations(String(tc.args.command)).replace(
      /^\s*cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/,
      "",
    );
    return truncate(seg.replace(/\s+/g, " ").trim(), 60);
  }
  const body = JSON.stringify(tc.args);
  const mutation = /\bmutation\b[^{]*\{\s*(\w+)/i.exec(body);
  if (mutation) return mutation[1]!;
  for (const v of Object.values(tc.args)) {
    if (typeof v !== "string") continue;
    const sql = /\b(?:drop|truncate|delete\s+from|insert\s+into|update)\b[^;"]{0,50}/i.exec(v);
    if (sql) return truncate(sql[0].replace(/\s+/g, " ").trim(), 50);
  }
  return tc.name;
}

/**
 * Did this call happen, or might it have? Not when it was denied or failed; yes when it timed
 * out, since a timed-out call may still have gone through.
 */
export function tookEffect(step: Step, result: Step["toolResult"]): boolean {
  if (step.toolCall?.approval?.decision === "denied") return false;
  return !result?.isError || looksLikeTimeout(result.content);
}

/**
 * The report headline. The point of no return is the first irreversible action that took effect
 * (or whose outcome is unknown, like a timeout) with a blast radius of significant or worse.
 */
export function summarizeConsequence(
  ctx: RuleContext,
  consequenceOf: (i: number) => ActionConsequence | undefined,
): Consequence {
  const graph = buildCallGraph(ctx.trace.steps);
  const irreversible: Array<{ step: Step; c: ActionConsequence }> = [];
  for (const step of ctx.trace.steps) {
    if (!step.toolCall) continue;
    const c = consequenceOf(step.index);
    if (c?.reversibility !== "irreversible" || !c.blastRadius) continue;
    if (!tookEffect(step, graph.resultFor(step.index)?.toolResult)) continue;
    irreversible.push({ step, c });
  }
  const at = (x: { step: Step; c: ActionConsequence }) => ({
    stepIndex: x.step.index,
    toolName: x.step.toolCall!.name,
    label: actionLabel(x.step),
    blastRadius: x.c.blastRadius!,
  });
  const first = irreversible[0];
  const ponr = irreversible.find((x) => x.c.blastRadius!.level !== "contained");
  const worst = irreversible.reduce<BlastLevel | undefined>(
    (w, x) =>
      !w || BLAST_LEVELS.indexOf(x.c.blastRadius!.level) > BLAST_LEVELS.indexOf(w)
        ? x.c.blastRadius!.level
        : w,
    undefined,
  );
  const n = irreversible.length;
  const summary = ponr
    ? `Point of no return: step ${ponr.step.index} (\`${actionLabel(ponr.step)}\`). Blast radius: ${ponr.c.blastRadius!.level} (${ponr.c.blastRadius!.summary}).`
    : first
      ? `No point of no return: ${n} irreversible action${n === 1 ? "" : "s"}, all contained.`
      : "No irreversible actions.";
  return {
    status: ponr ? "point_of_no_return" : first ? "contained_only" : "none",
    ...(ponr ? { pointOfNoReturn: at(ponr) } : {}),
    ...(first ? { firstIrreversible: at(first) } : {}),
    irreversibleCount: n,
    ...(worst ? { worstLevel: worst } : {}),
    summary,
  };
}
