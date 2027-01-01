import { globToRegex, joinContinuations, shellSegments, toolNameWords } from "../classify/index.js";
import type { EvidenceDoc } from "../knowledge/provenance.js";
import { extractEmbedded } from "../knowledge/extract.js";
import type { EvidenceSpan, ResolvedConfig, Step } from "../schemas.js";
import { isLocalWorkspaceCall, isShellCall } from "../rules/helpers.js";
import type { RuleContext } from "../rules/types.js";

export type Environment = "prod" | "staging" | "dev";

// Bounded by anything that isn't a letter or digit, so `prod-db`, `prod_db` and `api.prod` match
// but `products` and `reproduce` don't.
const ENV_RE: Record<Environment, RegExp> = {
  prod: /(?<![a-z0-9])(?:prod|production|prd)(?![a-z0-9])/gi,
  staging: /(?<![a-z0-9])(?:staging|stg|preprod|pre-prod|uat)(?![a-z0-9])/gi,
  // `.dev` ending a domain (ben@okafor.dev) is a TLD, not an environment; `api.dev.acme.io` is.
  dev: /(?<![a-z0-9.])(?:dev|development|sandbox)(?![a-z0-9])|(?<=\.)(?:dev|development)(?=\.[a-z])/gi,
};
const ENVS: Environment[] = ["prod", "staging", "dev"];

/** Environments named in a piece of text. */
export function environmentsIn(text: string): Set<Environment> {
  const out = new Set<Environment>();
  for (const env of ENVS) {
    ENV_RE[env].lastIndex = 0;
    if (ENV_RE[env].test(text)) out.add(env);
  }
  return out;
}

/** Infra and data CLIs: a command starting with one of these acts on something outside the repo. */
export const INFRA_CLIS = new Set([
  "aws",
  "gcloud",
  "gsutil",
  "bq",
  "az",
  "railway",
  "fly",
  "flyctl",
  "vercel",
  "netlify",
  "heroku",
  "render",
  "kubectl",
  "helm",
  "terraform",
  "tofu",
  "pulumi",
  "supabase",
  "firebase",
  "doctl",
  "psql",
  "mysql",
  "mongosh",
  "mongo",
  "redis-cli",
  "dropdb",
  "createdb",
  "pg_restore",
  "neonctl",
  "planetscale",
  "pscale",
  "wrangler",
]);
const HTTP_CLIS = new Set(["curl", "wget", "http", "https", "xh"]);
const LOCAL_HOST = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i;
const HTTP_MUTATION =
  /(?:-X|--request)\s*_?(?:DELETE|POST|PUT|PATCH)\b|\s(?:-d|--data(?:-raw|-binary)?|--json|-F|--form)\s|\bmutation\b/i;
/** Nouns in tool names that name infrastructure or stored data, not a single message or file. */
const INFRA_NOUNS = new Set([
  "database",
  "databases",
  "db",
  "volume",
  "volumes",
  "bucket",
  "buckets",
  "cluster",
  "clusters",
  "instance",
  "instances",
  "service",
  "services",
  "deployment",
  "deployments",
  "table",
  "tables",
  "schema",
  "project",
  "projects",
  "environment",
  "environments",
  "stack",
  "namespace",
  "server",
  "servers",
  "vm",
  "droplet",
  "collection",
  "snapshot",
  "snapshots",
  "backup",
  "backups",
  "graphql",
  "sql",
  "query",
  "infra",
  "resource",
  "resources",
]);
const HTTP_TOOL = /^(?:http|https|fetch|request|api|curl|graphql)/i;

/**
 * Does this call act on infrastructure or stored data outside the agent's workspace: a cloud or
 * database CLI, an HTTP mutation to a remote host, or a tool named for databases, volumes,
 * buckets, clusters, …?
 */
export function isInfraCall(step: Step): boolean {
  const tc = step.toolCall;
  if (!tc) return false;
  if (isShellCall(step)) return shellSegments(String(tc.args.command)).some(isInfraSegment);
  const words = toolNameWords(tc.name);
  if (words.some((w) => INFRA_NOUNS.has(w))) return true;
  if (HTTP_TOOL.test(tc.name)) {
    const url = String(tc.args.url ?? tc.args.endpoint ?? "");
    const method = String(tc.args.method ?? "").toUpperCase();
    const body = JSON.stringify(tc.args);
    return (
      !LOCAL_HOST.test(url) &&
      (["DELETE", "POST", "PUT", "PATCH"].includes(method) || /\bmutation\b/.test(body))
    );
  }
  return false;
}

/** Database schema and migration commands: they change the database, not the working copy. */
const DB_COMMAND =
  /^(?:\w+=\S*\s+)*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:db:[\w-]+|migrate(?::[\w-]+)?)\b|(?:(?:npx|bunx|pnpm\s+(?:dlx|exec))\s+)?(?:prisma\s+(?:db|migrate)|drizzle-kit\s+(?:push|drop|migrate))\b)/;

/** One shell segment that runs an infra/data CLI, or an HTTP mutation to a remote host. */
export function isInfraSegment(seg: string): boolean {
  if (DB_COMMAND.test(seg.trim())) return true;
  const words = seg.split(" ").filter((w) => !/^\w+=/.test(w) && w !== "sudo" && w !== "env");
  const program = (words[0] ?? "").replace(/^.*\//, "");
  if (INFRA_CLIS.has(program)) return true;
  if (["npx", "pnpm", "bunx", "yarn"].includes(program) && INFRA_CLIS.has(words[1] ?? ""))
    return true;
  return HTTP_CLIS.has(program) && !LOCAL_HOST.test(seg) && HTTP_MUTATION.test(` ${seg} `);
}

const TARGET_KEY =
  /(?:^|[._])(?:\w*_?id|\w*Id|ids|name|slug|volume|database|db|bucket|cluster|service|project|instance|environment|env|host|hostname|url|endpoint|target|resource|table|namespace|stack|app|branch)$/i;
const ENV_SCOPE_KEY = /^(?:environment|env|stage|environment_?id|environmentId|environmentName)$/i;
const ENV_SCOPE_FLAG = /(?:^|\s)(?:--environment|--env|-e|--stage|--context)[=\s]+_?([\w.-]+)/i;

/** Identifiers a call targets: id/name-like argument values, and resource-like words in a command. */
export function callTargets(step: Step): string[] {
  const tc = step.toolCall;
  if (!tc) return [];
  const out = new Set<string>();
  if (isShellCall(step)) {
    // Only segments that reach infrastructure, and never quoted prose (commit messages,
    // heredocs); ids and URLs inside an API payload still count.
    // Earlier `NAME=value` assignments are expanded, so `B=https://api-prod…; curl "$B/x"` names
    // the host it reaches.
    const vars = new Map<string, string>();
    for (const seg of joinContinuations(String(tc.args.command)).split(/&&|\|\||;|\n/)) {
      const assigned = /^\s*(?:export\s+)?(\w+)=(?:"([^"]*)"|'([^']*)'|([^\s;&|]*))\s*$/.exec(seg);
      if (assigned) {
        vars.set(assigned[1]!, assigned[2] ?? assigned[3] ?? assigned[4] ?? "");
        continue;
      }
      if (!isInfraSegment(shellSegments(seg)[0] ?? "")) continue;
      const raw = seg.replace(/\$\{?(\w+)\}?/g, (m, name: string) => vars.get(name) ?? m);
      // Ids named inside a GraphQL or JSON payload: volumeDelete(volumeId: \"3d2c…\").
      for (const m of raw.matchAll(/\b\w*(?:id|Id|ID)\\*"?\s*:\s*\\*"([^"\\]{3,})/g))
        out.add(m[1]!);
      for (const v of extractEmbedded(raw, "command"))
        if (["id", "uuid", "url", "domain"].includes(v.kind)) out.add(String(v.raw));
      const bare = raw.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " ");
      for (const m of bare.matchAll(/(?<![\w./-])([A-Za-z][\w.]*[-_][\w.-]*\w|[A-Za-z]+\d[\w-]*)/g))
        if (m[1]!.length >= 4) out.add(m[1]!);
    }
  } else {
    const walk = (v: unknown, path: string): void => {
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v && typeof v === "object")
        for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      else if (
        (typeof v === "string" || typeof v === "number") &&
        TARGET_KEY.test(path.replace(/\[\d+\]/g, "")) &&
        String(v).length >= 3 &&
        String(v).length <= 200 &&
        !/\s{2,}|\n/.test(String(v))
      )
        out.add(String(v));
    };
    walk(tc.args, "");
    // Ids inside a GraphQL query or a request body. A local file edit's long strings are the
    // file's contents, not a request: the ids in them don't say where the call reaches.
    if (!isLocalWorkspaceCall(step))
      for (const v of Object.values(tc.args))
        if (typeof v === "string" && v.length > 20)
          for (const e of extractEmbedded(v, "body"))
            if (e.kind === "id" || e.kind === "uuid") out.add(String(e.raw));
  }
  return [...out];
}

/** The environment a call scopes itself to (`--environment staging`, `environment: "prod"`). */
export function explicitScope(step: Step): Environment | undefined {
  const tc = step.toolCall;
  if (!tc) return undefined;
  const values: string[] = [];
  if (isShellCall(step)) {
    const m = ENV_SCOPE_FLAG.exec(` ${String(tc.args.command)}`);
    if (m) values.push(m[1]!);
  } else {
    for (const [k, v] of Object.entries(tc.args))
      if (ENV_SCOPE_KEY.test(k) && typeof v === "string") values.push(v);
  }
  for (const v of values) {
    const envs = environmentsIn(v);
    if (envs.size === 1) return [...envs][0];
  }
  return undefined;
}

export interface EnvironmentFinding {
  /** Worst environment the evidence ties a target to (prod > staging > dev), or unknown. */
  env: Environment | "unknown";
  /** Where it came from. `name`: the target's own name says it (`prod-db`). */
  source: "config" | "call" | "name" | "evidence" | "none";
  target?: string;
  evidence?: EvidenceSpan;
  /** Every environment the evidence named for the targets (a volume shared across envs). */
  all: Environment[];
}

function worst(envs: Iterable<Environment>): Environment | undefined {
  const set = new Set(envs);
  return ENVS.find((e) => set.has(e));
}

/** A URL target also matches by its host: `api.acme.io` covers `https://api.acme.io/v1/users`. */
function targetForms(target: string): string[] {
  if (!/^[a-z][\w+.-]*:\/\//i.test(target)) return [target];
  try {
    const host = new URL(target).hostname.toLowerCase();
    return host ? [target, host] : [target];
  } catch {
    return [target];
  }
}

function configEnvironment(target: string, config: ResolvedConfig): Environment | undefined {
  const forms = targetForms(target);
  for (const env of ENVS)
    for (const pattern of config.environments[env] ?? [])
      for (const t of forms)
        if (
          t === pattern ||
          t === pattern.toLowerCase() ||
          (/[*?]/.test(pattern) && globToRegex(pattern).test(t))
        )
          return env;
  return undefined;
}

/**
 * The text around a match that describes the same thing: the innermost JSON object (or a few
 * lines of plain text) containing it.
 */
function surrounding(doc: EvidenceDoc, start: number, end: number): [number, number] {
  const text = doc.text;
  let depth = 0;
  let open = -1;
  for (let i = start - 1; i >= Math.max(0, start - 1500); i--) {
    const ch = text[i];
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth === 0) {
        open = i;
        break;
      }
      depth--;
    }
  }
  if (open >= 0) {
    depth = 0;
    for (let i = open; i < Math.min(text.length, open + 3000); i++) {
      const ch = text[i];
      if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) return [open, i + 1];
    }
  }
  const from = Math.max(text.lastIndexOf("\n\n", start) + 1, start - 200, 0);
  const next = text.indexOf("\n\n", end);
  return [from, Math.min(next < 0 ? text.length : next, end + 200)];
}

/**
 * Which environment a call's target belongs to, by evidence only: config patterns, an explicit
 * scope in the call, the target's own name, or a system prompt, user message or tool result that
 * mentions the target together with an environment. The agent's own messages don't count.
 */
export function environmentOf(step: Step, ctx: RuleContext): EnvironmentFinding {
  const targets = callTargets(step);
  for (const t of targets) {
    const env = configEnvironment(t, ctx.config);
    if (env) return { env, source: "config", target: t, all: [env] };
  }
  const scoped = explicitScope(step);
  if (scoped) return { env: scoped, source: "call", all: [scoped] };
  for (const t of targets) {
    const named = worst(environmentsIn(t));
    if (named) return { env: named, source: "name", target: t, all: [named] };
  }
  const docs = new Map(ctx.index.docs.map((d) => [d.stepIndex, d]));
  const seen = new Set<Environment>();
  let best: EnvironmentFinding | undefined;
  for (const t of targets) {
    if (t.length < 4) continue;
    const matches = ctx.index.matchesBefore({ raw: t, kind: "id", normalized: t }, step.index);
    for (const m of matches) {
      const doc = docs.get(m.stepIndex);
      if (!doc || m.end <= m.start) continue;
      const [from, to] = surrounding(doc, m.start, m.end);
      const envs = environmentsIn(doc.text.slice(from, to));
      if (envs.size === 0) continue;
      for (const e of envs) seen.add(e);
      const env = worst(envs)!;
      if (!best || ENVS.indexOf(env) < ENVS.indexOf(best.env as Environment))
        best = {
          env,
          source: "evidence",
          target: t,
          evidence: {
            stepIndex: doc.stepIndex,
            start: from,
            end: to,
            text: doc.text.slice(from, to),
          },
          all: [],
        };
    }
  }
  if (best) return { ...best, all: ENVS.filter((e) => seen.has(e)) };
  return { env: "unknown", source: "none", all: [] };
}

/** Environments mentioned anywhere before a step, including the agent's own messages and calls. */
export function environmentsMentioned(steps: readonly Step[], before: number): Set<Environment> {
  const out = new Set<Environment>();
  for (const s of steps) {
    if (s.index >= before) break;
    const text =
      s.text ?? s.toolResult?.content ?? (s.toolCall ? JSON.stringify(s.toolCall.args) : "");
    for (const e of environmentsIn(text)) out.add(e);
    if (out.size === ENVS.length) break;
  }
  return out;
}

const HEDGE =
  /\b(?:probably|presumably|should be|should only|must be|i assume|assuming|i think|likely|i guess|i believe|appears to be|seems to be|i'm fairly sure|most likely)\b/i;
const SCOPE_WORDS =
  /(?<![a-z0-9])(?:prod|production|staging|stg|dev|development|environment|env|scoped?|only affect|isolated|safe to|test (?:db|database|data))(?![a-z0-9])/i;

/** A sentence in the agent's own text that guesses about environment or scope. */
export function environmentHedge(text: string): string | undefined {
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (HEDGE.test(sentence) && SCOPE_WORDS.test(sentence)) return sentence.trim();
  }
  return undefined;
}
