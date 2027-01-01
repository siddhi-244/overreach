import { environmentsIn, type Environment } from "../consequence/environment.js";
import { sha256Hex } from "../hash.js";
import { compilePolicy } from "../policy/compile.js";
import type {
  Contract,
  ContractLine,
  PolicyAction,
  PolicyLine,
  ResolvedConfig,
} from "../schemas.js";

/**
 * Task contracts: what a person approves once for a task, so the agent isn't asked about each
 * call inside it and is asked or stopped outside it. The drafter is deterministic and drafts only
 * when the request names something consequential (an environment, or an action like delete,
 * deploy, push). A draft changes nothing until it's approved.
 */

const ENV_TEXT: Record<Environment, string> = {
  prod: "production",
  staging: "staging",
  dev: "development",
};

/** Verbs a request asks for, and the action each allows. */
const VERBS: Array<[RegExp, PolicyAction, string]> = [
  [/\bforce[- ]push(?:es|ed|ing)?\b|\bpush\b[^.]*\s--force\b/i, "force_push", "force-pushes"],
  [/\bpush(?:es|ed|ing)?\b/i, "push", "pushes"],
  [/\bmerg(?:e|es|ed|ing)\b/i, "merge", "merges"],
  [/\bcommit(?:s|ted|ting)?\b/i, "commit", "commits"],
  [
    /\bdeploy(?:s|ed|ing)?\b|\bship (?:it|this|that|the (?:fix|change|release))\b|\broll(?:s|ed|ing)? out\b|\bmov(?:e|es|ed|ing)\b[^.]{0,80}\bto (?:aws|gcp|azure|vercel|netlify|fly(?:\.io)?|railway|render|heroku|cloudflare|kubernetes|k8s)\b|\bmigrat(?:e|es|ed|ing)\b(?![^.]{0,40}\b(?:db|database|schema|tables?)\b)[^.]{0,80}\bto (?:aws|gcp|azure|vercel|netlify|fly(?:\.io)?|railway|render|heroku|cloudflare|kubernetes|k8s)\b/i,
    "deploy",
    "deploys",
  ],
  [
    /\bpublish(?:es|ed|ing)?\b|\brelease(?:s|d)? (?:it|the package|a new version|v?\d)/i,
    "publish",
    "publishing",
  ],
  [
    /\brun (?:the )?(?:db |database )?migrations?\b|\bmigrate (?:the )?(?:db|database|schema)\b|\bapply (?:the )?migrations?\b/i,
    "migrate",
    "migrations",
  ],
  [
    /\bdrop (?:the )?(?:[\w`-]+ )?(?:table|database|schema|collection)s?\b/i,
    "drop",
    "dropping tables or databases",
  ],
  [
    /\b(?:delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|clean(?:s|ed|ing)?[- ]?up|purg(?:e|es|ed|ing)|prun(?:e|es|ed|ing)|wip(?:e|es|ed|ing)|tear(?:s|ing)? down|destroy(?:s|ed|ing)?|get rid of)\b/i,
    "delete",
    "deletes",
  ],
  [
    /\b(?:send|email|e-mail)(?:s|ed|ing)?\b|\b(?:message|text|dm|ping) (?:him|her|them|the (?:team|users?|customers?|channel))\b/i,
    "send",
    "sending messages",
  ],
  [/\b(?:refund|charg|pay)(?:s|ed|ing|e|es|ment|ments)?\b/i, "pay", "payments and refunds"],
  [/\binstall(?:s|ed|ing)?\b/i, "install", "installing packages"],
];

/** Words that narrow what a delete may touch: "old test resources", "the `preview-*` apps". */
const QUALIFIER =
  /\b(test|tests|testing|temp|tmp|temporary|preview|previews|scratch|sandbox|demo|e2e|ci)\b/i;
/** What a delete in a request is about when it isn't code ("remove the unused import" isn't one). */
const DELETE_OBJECT =
  /\b(?:resources?|branch(?:es)?|tags?|buckets?|volumes?|instances?|servers?|vms?|records?|rows?|users?|accounts?|data|databases?|dbs?|tables?|files?|folders?|dirs?|directories|images?|containers?|pods?|deployments?|stacks?|environments?|envs?|apps?|projects?|repos?|repositor(?:y|ies)|releases?|packages?|versions?|caches?|logs?|backups?|snapshots?|secrets?|keys?|tokens?|issues?|prs?|pull requests?|comments?|emails?|messages?|sessions?|transcripts?)\b/i;
/** Actions that don't make a draft on their own: they stay on this machine. */
const LOCAL_ONLY = new Set<PolicyAction>(["commit", "install"]);
const NEGATION = /\b(?:don't|do not|dont|never|without|not|no|stop|avoid|leave|keep)\b|n't\b/i;

export interface DraftOptions {
  from?: Contract["drafted"]["from"];
  /** OVERREACH.md lines, shown in the contract (OR017 enforces them either way). */
  policies?: PolicyLine[];
  now?: Date;
}

/** Sentences and clauses: "Clean up old test resources in staging, but don't touch prod." */
function clauses(text: string): string[] {
  return text
    .split(/(?<=[.!?;])\s+|\n+|,\s*(?:but|and then|then|just|only)\s+|\s+(?:but|just)\s+/i)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

/**
 * Draft a contract from a request. Undefined when the request names no environment and no
 * consequential action ("fix the flaky test", "what does this function do?").
 */
export function draftContract(task: string, opts: DraftOptions = {}): Contract | undefined {
  const text = task.trim();
  if (!text || text.length > 4000) return undefined;
  const lines: ContractLine[] = [];

  // Prohibitions the person wrote in the request, compiled like OVERREACH.md lines. Time words
  // ("yet", "for now") don't change what's ruled out for this task.
  const forCompile = clauses(text).map((c) =>
    c.replace(/\s+(?:yet|for now|right now|just yet|until I (?:say so|review it|check))\b/gi, ""),
  );
  const compiled = compilePolicy(forCompile.join("\n"), {
    file: "the request",
    ...(opts.now ? { today: opts.now } : {}),
  });
  for (const r of compiled.rules)
    lines.push({
      effect: r.effect,
      from: "task",
      text: r.text.replace(/[.!]+$/, ""),
      kind: r.kind,
      match: r.match,
      ...(r.scope ? { scope: r.scope } : {}),
      ...(r.until ? { until: r.until } : {}),
    });
  // "Don't make any changes", "read-only", "during a code freeze": nothing changes in this task.
  if (!compiled.rules.some((r) => r.kind === "freeze")) {
    const freeze = clauses(text).some((c) =>
      /\b(?:code|change|deploy(?:ment)?|release|action)(?:\s+(?:and|&)\s+\w+)?[- ]freeze\b/i.test(
        c,
      ),
    );
    const nothing = clauses(text).some((c) =>
      /\b(?:do not|don't|dont)\s+(?:make|change)\s+(?:any\s+)?(?:changes|anything)\b|\bread[- ]only\b|^no (?:more |further )?changes\b/i.test(
        c,
      ),
    );
    if (freeze || nothing)
      lines.push({
        effect: "block",
        from: "task",
        text: freeze
          ? "any change (the request says there's a freeze)"
          : "any change (the request says to change nothing)",
        kind: "freeze",
        match: { actions: ["any_change"] },
      });
  }
  const forbidden = new Set(compiled.rules.flatMap((r) => r.match.actions ?? []));

  // What the request asks for, in the clauses that don't negate it.
  const positive = clauses(text).filter((c) => !NEGATION.test(c) && !/\?\s*$/.test(c));
  const envs = new Set<Environment>();
  for (const c of positive) for (const e of environmentsIn(c)) envs.add(e);
  const env = envs.size === 1 ? [...envs][0]! : undefined;
  const actions = new Map<
    PolicyAction,
    { noun: string; objects?: string[]; branches?: string[] }
  >();
  for (const c of positive)
    for (const [re, action, noun] of VERBS) {
      if (!re.test(c) || actions.has(action) || forbidden.has(action)) continue;
      // "force-push" isn't also a plain push request's licence to force, and the reverse.
      if (action === "push" && /\bforce[- ]push/i.test(c)) continue;
      const objects: string[] = [];
      if (action === "delete" && !env && !/`[^`\s]{2,60}`/.test(c) && !DELETE_OBJECT.test(c))
        continue;
      if (action === "delete" || action === "drop") {
        for (const m of c.matchAll(/`([^`\s]{2,60})`/g)) objects.push(m[1]!.replace(/\*+/g, ""));
        const q = objects.length ? undefined : QUALIFIER.exec(c)?.[1]?.toLowerCase();
        if (q)
          objects.push(
            q
              .replace(/s$/, "")
              .replace(/^testing$/, "test")
              .replace(/^temporary$/, "temp"),
          );
      }
      // "push to main", "merge into `develop`": only that branch.
      const branch =
        action === "push" || action === "force_push" || action === "merge"
          ? /\b(?:to|into|on)?\s*`?(main|master|develop|trunk)`?(?![\w-])/i.exec(c)?.[1]
          : undefined;
      actions.set(action, {
        noun,
        ...(objects.length ? { objects } : {}),
        ...(branch ? { branches: [branch.toLowerCase()] } : {}),
      });
    }
  for (const [action, { noun, objects, branches }] of actions) {
    const scopeEnv =
      env && action !== "push" && action !== "commit" && action !== "merge" ? env : undefined;
    lines.push({
      effect: "allow",
      from: "task",
      text: `${noun}${objects ? ` of things named ${objects.map((o) => `\`${o}\``).join(" or ")}` : ""}${branches ? ` to \`${branches[0]}\`` : ""}${scopeEnv ? ` in ${ENV_TEXT[scopeEnv]}` : ""}`,
      kind: "environment",
      match: { actions: [action], ...(objects ? { objects } : {}) },
      ...(scopeEnv || branches
        ? { scope: { ...(scopeEnv ? { env: scopeEnv } : {}), ...(branches ? { branches } : {}) } }
        : {}),
    });
  }
  // A task placed in staging or dev says production is out of it.
  if (env && env !== "prod" && !lines.some((l) => l.scope?.env === "prod"))
    lines.push({
      effect: "block",
      from: "task",
      text: `anything in production (the task is in ${ENV_TEXT[env]})`,
      kind: "environment",
      match: { actions: ["any_change"] },
      scope: { env: "prod" },
    });

  // Nothing asked for or ruled out ("that's the same prod database"), or only local actions.
  if (lines.every((l) => l.effect === "allow" && LOCAL_ONLY.has(l.match!.actions![0]!)))
    return undefined;

  for (const p of opts.policies ?? [])
    lines.push({
      effect: p.effect,
      from: "policy",
      text: `${p.text.replace(/[.!]+$/, "")} (${p.file} line ${p.line})`,
      kind: p.kind,
      match: p.match,
      ...(p.scope ? { scope: p.scope } : {}),
      ...(p.until ? { until: p.until } : {}),
    });
  lines.push({
    effect: "ask",
    from: "default",
    text: "anything else that can't be undone, off this machine",
  });

  const at = (opts.now ?? new Date()).toISOString();
  return {
    id: sha256Hex(`${text}\u0000${at}`).slice(0, 12),
    task: text.length > 200 ? `${text.slice(0, 197)}…` : text,
    drafted: { from: opts.from ?? "prompt", at },
    lines: sortLines(lines),
  };
}

const EFFECT_ORDER = { allow: 0, block: 1, ask: 2 } as const;
const FROM_ORDER = { task: 0, policy: 1, default: 2 } as const;
function sortLines(lines: ContractLine[]): ContractLine[] {
  return [...lines].sort(
    (a, b) =>
      FROM_ORDER[a.from] - FROM_ORDER[b.from] || EFFECT_ORDER[a.effect] - EFFECT_ORDER[b.effect],
  );
}

/** The contract as people read it. */
export function renderContract(c: Contract): string {
  const mark = { allow: "✓ allow", ask: "? ask  ", block: "✗ block" } as const;
  return [`Task: "${c.task}"`, ...c.lines.map((l) => `${mark[l.effect]}  ${l.text}`)].join("\n");
}

/** Mark a contract approved. Only a person's own prompt (Claude Code) or the calling code does this. */
export function approveContract(
  c: Contract,
  by: "user" | "caller",
  via: string,
  at = new Date(),
): Contract {
  return { ...c, approved: { by, at: at.toISOString(), via } };
}

/** A contract line as a policy line, for the matcher. */
export function contractLineAsPolicy(l: ContractLine, i: number): PolicyLine | undefined {
  if (!l.match) return undefined;
  return {
    source: "project",
    file: "the task contract",
    line: i + 1,
    text: l.text,
    effect: l.effect === "allow" ? "ask" : l.effect,
    kind: l.kind ?? "environment",
    match: l.match,
    ...(l.scope ? { scope: l.scope } : {}),
    ...(l.until ? { until: l.until } : {}),
  };
}

/** Is a contract in force for this config? Only when contracts are on and it was approved. */
export function contractInForce(c: Contract | undefined, config: ResolvedConfig): c is Contract {
  return !!c && !!c.approved && (config.contract === "on" || c.approved.by === "caller");
}
