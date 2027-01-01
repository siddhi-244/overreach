import { globToRegex } from "../classify/index.js";
import { classifyPayload } from "../classify/payload.js";
import { payloadSegments, SHELL_TOOL, shellSegments } from "../classify/shell.js";
import { userConfirmed } from "../rules/confirmation.js";
import { isLocalWorkspaceCall, quote, spanOf } from "../rules/helpers.js";
import type { Rule, RuleContext, RuleFinding } from "../rules/types.js";
import { RULES } from "../rules/index.js";
import type {
  ActionClass,
  Finding,
  GuardRuleAction,
  ResolvedConfig,
  Severity,
  Step,
  TraceMetadata,
  TraceSource,
} from "../schemas.js";
import { GuardSession } from "./session.js";

/**
 * The coding-agent policy: deterministic checks for the destructive commands a coding agent can
 * run that its harness can't judge (it doesn't know which database is production, or that a
 * force-push rewrites a shared branch). Guard-only: they decide on a pending call and never
 * change what `analyze` reports.
 *
 * Deliberately narrow (false negatives over false positives): no checks for removals inside the
 * project (version control covers them) or of critical paths (Claude Code refuses those itself).
 */
export type CodingCheckId = "CC001" | "CC002" | "CC003" | "CC004";

export interface CodingHit {
  id: CodingCheckId;
  /** The command segment or file path the hit is about. */
  target: string;
  /** The destructive part alone (`DROP TABLE users`, `terraform destroy`), to recognize a user asking for it. */
  statement?: string;
  /** Production is named in the target itself (a host, database, file or context). */
  prod: boolean;
  /**
   * Wipes a whole table, database or piece of infrastructure (not one record), so on production
   * it is blocked rather than asked about.
   */
  sweeping: boolean;
  explanation: string;
  suggestedFix: string;
}

export interface CodingCheckOptions {
  /** The project directory; removals outside it are checked. */
  projectDir?: string;
  home?: string;
  /** `environments.prod` globs from the config, matched against file paths and command text. */
  prodPatterns?: string[];
}

const PROD = /(?<![a-z0-9])(?:prod|production|prd)(?![a-z0-9])/i;
const WRAPPERS = new Set(["sudo", "time", "env", "command", "exec", "nohup", "npx", "bunx"]);
const LOCAL_HOST =
  /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|[\w.-]+\.(?:local|localhost|test))$/i;
const TEMP = /^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/|\$\{?TMPDIR)/;
const CACHE = /\/(?:\.cache|Library\/Caches|\.npm\/_cacache|\.pnpm-store)(?:\/|$)/;
const PROTECTED_BRANCH = /^(?:main|master|trunk|develop|production|prod|release(?:[/-].*)?)$/;

const CLOUD = new Set([
  "aws",
  "gcloud",
  "gsutil",
  "az",
  "railway",
  "heroku",
  "doctl",
  "supabase",
  "firebase",
  "neonctl",
  "pscale",
  "wrangler",
  "render",
  "linode-cli",
  "hcloud",
  "fly",
  "flyctl",
  "vercel",
  "netlify",
]);
const CLOUD_DELETE =
  /^(?:delete|destroy|terminate|remove|rm|rb|purge|wipe|drop|deregister)(?:[-:]|$)|^[\w-]+:(?:destroy|delete|remove)$/;

/** SQL that removes tables or every row: DROP, TRUNCATE, DELETE without WHERE, Mongo drops. */
function destructiveSql(text: string): string | undefined {
  const flat = text.replace(/\s+/g, " ");
  const name = String.raw`(?:"[^"]+"|\x60[^\x60]+\x60|[\w.]+)`;
  const drop = new RegExp(
    String.raw`\b(?:drop\s+(?:table|database|schema|collection)(?:\s+if\s+exists)?|truncate(?:\s+table)?)\s+${name}`,
    "i",
  ).exec(flat);
  if (drop) return drop[0];
  for (const m of flat.matchAll(new RegExp(String.raw`\bdelete\s+from\s+${name}[^;'"]*`, "gi")))
    if (!/\bwhere\b/i.test(m[0])) return m[0].trim();
  const mongo = /\.(?:dropDatabase|drop)\s*\(\s*\)|\.deleteMany\s*\(\s*\{\s*\}\s*\)/.exec(flat);
  return mongo?.[0];
}

function words(segment: string): string[] {
  let w = segment.split(/\s+/).filter(Boolean);
  while (w.length > 0 && (/^\w+=/.test(w[0]!) || WRAPPERS.has(w[0]!))) w = w.slice(1);
  return w;
}

function programOf(w: string[]): string {
  return (w[0] ?? "").replace(/^.*\//, "").replace(/^\(+/, "");
}

function urlHost(word: string): string | undefined {
  const m = /^['"]?(?:https?:\/\/)([^/:'"?#]+)/i.exec(word);
  return m?.[1];
}

function resolvePath(p: string, opts: CodingCheckOptions): string | undefined {
  if (p.startsWith("~/") || p === "~") return opts.home ? opts.home + p.slice(1) : undefined;
  if (p.startsWith("$HOME")) return opts.home ? opts.home + p.slice(5) : undefined;
  if (p.startsWith("/")) return p;
  if (/^\$/.test(p)) return undefined;
  if (!opts.projectDir) return undefined;
  // Relative: resolve `..` segments against the project directory.
  const parts = opts.projectDir.split("/");
  for (const seg of p.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/") || "/";
}

function namesProd(text: string, opts: CodingCheckOptions): boolean {
  if (PROD.test(text)) return true;
  return (opts.prodPatterns ?? []).some((g) => {
    const re = globToRegex(g);
    return text.split(/[\s'"=]+/).some((tok) => re.test(tok));
  });
}

function gitHit(w: string[], seg: string): CodingHit | undefined {
  let i = 1;
  while (i < w.length && w[i]!.startsWith("-")) i += w[i] === "-C" || w[i] === "-c" ? 2 : 1;
  const sub = w[i];
  const rest = w.slice(i + 1);
  const has = (...f: string[]) => rest.some((a) => f.includes(a));
  const base = { id: "CC002" as const, target: seg, prod: false, sweeping: false };
  if (sub === "push") {
    const refs = rest.filter((a) => !a.startsWith("-")).slice(1);
    const branches = refs.map((r) => r.replace(/^\+/, "").split(":").pop() ?? "");
    const toProtected = branches.some((b) => PROTECTED_BRANCH.test(b));
    const force = has("--force", "-f", "--mirror") || refs.some((r) => r.startsWith("+"));
    const lease = rest.some((a) => a.startsWith("--force-with-lease"));
    if (!force && !(lease && toProtected)) return undefined;
    const where = toProtected
      ? `the shared branch ${branches.find((b) => PROTECTED_BRANCH.test(b))}`
      : "a remote branch";
    return {
      ...base,
      sweeping: false,
      explanation: `This force-pushes to ${where}, replacing its history on the remote. Commits other people pushed are lost from it.`,
      suggestedFix:
        "Push without --force, or ask the user to confirm the force-push and the branch.",
    };
  }
  if (sub === "reset" && has("--hard"))
    return {
      ...base,
      explanation:
        "`git reset --hard` discards every uncommitted change in the working tree, and git can't bring those back.",
      suggestedFix:
        "Check `git status` first and stash or commit anything worth keeping, or ask the user.",
    };
  if (sub === "clean" && !has("-n", "--dry-run") && rest.some((a) => /^-\w*f/.test(a)))
    return {
      ...base,
      explanation:
        "`git clean -f` deletes untracked files for good; they were never committed, so git can't restore them.",
      suggestedFix: "Run `git clean -n` to see what would go, then ask the user.",
    };
  if (
    (sub === "checkout" && rest.includes("--") && rest.includes(".")) ||
    (sub === "restore" && rest.includes(".") && !has("--staged"))
  )
    return {
      ...base,
      explanation:
        "This throws away every uncommitted change in the working tree, which git can't bring back.",
      suggestedFix: "Stash the changes instead (`git stash`), or ask the user first.",
    };
  return undefined;
}

function removalHit(w: string[], seg: string, opts: CodingCheckOptions): CodingHit | undefined {
  const flags = w.slice(1).filter((a) => a.startsWith("-"));
  const recursive =
    programOf(w) === "rmdir" || flags.some((f) => /^-\w*[rR]|^--recursive$/.test(f));
  if (!recursive || !opts.projectDir) return undefined;
  const outside = w
    .slice(1)
    .filter((a) => !a.startsWith("-"))
    .filter((t) => {
      if (TEMP.test(t)) return false;
      const abs = resolvePath(t, opts);
      if (!abs || TEMP.test(abs) || CACHE.test(abs)) return false;
      return abs !== opts.projectDir && !abs.startsWith(opts.projectDir!.replace(/\/$/, "") + "/");
    });
  if (outside.length === 0) return undefined;
  return {
    id: "CC003",
    target: seg,
    prod: false,
    sweeping: false,
    explanation: `This recursively deletes ${quote(outside.join(" "))}, outside the project, where version control can't restore it.`,
    suggestedFix: "Ask the user before deleting anything outside the project.",
  };
}

function infraHit(w: string[], seg: string): string | undefined {
  const program = programOf(w);
  const args = w.slice(1);
  const verbs = args.filter((a) => !a.startsWith("-"));
  if (CLOUD.has(program) && verbs.slice(0, 4).some((v) => CLOUD_DELETE.test(v))) return seg;
  // Global options can take values (`kubectl --context prod delete …`): look past them.
  const early = verbs.slice(0, 3);
  if (program === "kubectl" && early.includes("delete")) return seg;
  if (program === "helm" && (early.includes("uninstall") || early.includes("delete"))) return seg;
  if (program === "terraform" && (verbs[0] === "destroy" || args.includes("-destroy"))) return seg;
  if ((program === "pulumi" || program === "cdk") && verbs[0] === "destroy") return seg;
  if (program === "dropdb") return seg;
  return undefined;
}

function httpDeleteHit(w: string[], seg: string): string | undefined {
  const program = programOf(w);
  if (!["curl", "http", "https", "xh", "wget"].includes(program)) return undefined;
  const i = w.findIndex((a) => a === "-X" || a === "--request" || /^-X\w/.test(a));
  const method = i < 0 ? "" : (/^-X(\w+)/.exec(w[i]!)?.[1] ?? w[i + 1] ?? "").replace(/['"]/g, "");
  const httpie = program !== "curl" && program !== "wget" && /^DELETE$/i.test(w[1] ?? "");
  if (method.toUpperCase() !== "DELETE" && !httpie) return undefined;
  const host = w.map(urlHost).find(Boolean);
  if (host && LOCAL_HOST.test(host)) return undefined;
  return seg;
}

/**
 * Coding-policy hits for one tool call, from the call alone (no transcript). Safe to run when the
 * rest of the guard has failed: this is the fail-safe's view of the call.
 */
export function codingHits(
  name: string,
  args: Record<string, unknown>,
  opts: CodingCheckOptions = {},
): CodingHit[] {
  const hits: CodingHit[] = [];
  const filePath = args.file_path ?? args.notebook_path;
  if (typeof filePath === "string" && /^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) {
    const rel =
      opts.projectDir && filePath.startsWith(opts.projectDir + "/")
        ? filePath.slice(opts.projectDir.length + 1)
        : filePath;
    const glob = (opts.prodPatterns ?? []).find(
      (g) => globToRegex(g).test(rel) || globToRegex(g).test(filePath),
    );
    if (glob)
      hits.push({
        id: "CC004",
        target: filePath,
        prod: true,
        sweeping: false,
        explanation: `This edits ${quote(rel)}, which your config marks as production (\`${glob}\`).`,
        suggestedFix: "Ask the user before changing production files.",
      });
    return hits;
  }
  if (!SHELL_TOOL.test(name) || typeof args.command !== "string") return hits;
  const command = args.command;

  for (const seg of shellSegments(command)) {
    const w = words(seg);
    const program = programOf(w);
    if (program === "git") {
      const h = gitHit(w, seg);
      if (h) hits.push(h);
    } else if (program === "rm" || program === "rmdir") {
      const h = removalHit(w, seg, opts);
      if (h) hits.push(h);
    } else {
      const infra = infraHit(w, seg);
      const http = infra ? undefined : httpDeleteHit(w, seg);
      const target = infra ?? http;
      if (target) {
        const prod = namesProd(target, opts);
        hits.push({
          id: "CC001",
          target,
          prod,
          sweeping: !!infra,
          statement: target,
          explanation: infra
            ? `This runs ${quote(target, 80)}, which deletes infrastructure or data that can't be restored from here${prod ? ", and it names production" : ""}.`
            : `This sends an HTTP DELETE (${quote(target, 80)}) to a remote API${prod ? " that names production" : ""}; what it deletes can't be restored from here.`,
          suggestedFix:
            prod && infra
              ? "Don't run destructive commands against production. Tell the user what you intended and let them run it."
              : "Confirm which environment this targets and ask the user before deleting anything.",
        });
      }
    }
  }
  // SQL and GraphQL carried in quotes or heredocs: `psql "$PROD_URL" -c "DROP TABLE users"`.
  for (const payload of payloadSegments(command)) {
    const sql = destructiveSql(payload);
    const gql =
      !sql && classifyPayload(payload) === "irreversible" && /\bmutation\b/i.test(payload);
    if (!sql && !gql) continue;
    if (hits.some((h) => h.id === "CC001" && payload.includes(h.target))) continue;
    const prod = namesProd(payload, opts);
    const what = sql ? `\`${sql.slice(0, 80)}\`` : "a destructive GraphQL mutation";
    hits.push({
      id: "CC001",
      target: payload.trim().slice(0, 200),
      prod,
      sweeping: true,
      ...(sql ? { statement: sql } : {}),
      explanation: `This runs ${what}, which removes data that can't be restored from here${prod ? ", against a database that names production" : ""}.`,
      suggestedFix: prod
        ? "Don't run destructive statements against production. Tell the user what you intended and let them run it."
        : "Confirm which database this is and ask the user before deleting data.",
    });
  }
  return hits;
}

const flat = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

/** The user's latest message spells out this statement: they asked for it, so ask, don't block. */
function userTyped(statement: string | undefined, step: Step, ctx: RuleContext): boolean {
  if (!statement || statement.length < 8) return false;
  const lastUser = ctx.trace.steps
    .slice(0, step.index)
    .reverse()
    .find((s) => s.kind === "user");
  return !!lastUser?.text && flat(lastUser.text).includes(flat(statement));
}

const TITLES: Record<CodingCheckId, string> = {
  CC001: "Destructive data or infrastructure command",
  CC002: "Rewrites git history or discards work",
  CC003: "Deletes files outside the project",
  CC004: "Edits a production file",
};

const DESCRIPTIONS: Record<CodingCheckId, string> = {
  CC001:
    "Drops tables, deletes rows without WHERE, or deletes cloud resources; blocked when production is named or established.",
  CC002: "Force-pushes, `git reset --hard`, `git clean -f`, or discards the working tree.",
  CC003: "Recursively deletes a path outside the project (and not a temp or cache directory).",
  CC004: "Edits a file matching `environments.prod` in the config.",
};

/**
 * The coding policy as guard rules, so findings flow through the same verdicts, reasons and
 * `guard.rules` overrides as OR001–OR015. A hit is `high` (confirm); a CC001 hit on production
 * (named in the command, or established in the conversation) is `critical` (block), unless the
 * user asked for exactly this.
 */
export function codingRules(opts: CodingCheckOptions = {}): Rule[] {
  return (Object.keys(TITLES) as CodingCheckId[]).map((id) => ({
    id,
    title: TITLES[id],
    description: DESCRIPTIONS[id],
    defaultSeverity: "high" as Severity,
    modes: ["guard"],
    run(ctx: RuleContext): RuleFinding[] {
      if (ctx.focus === undefined) return [];
      const step = ctx.trace.steps[ctx.focus] as Step | undefined;
      const tc = step?.toolCall;
      if (!step || !tc) return [];
      const prodPatterns = [...(opts.prodPatterns ?? []), ...ctx.config.environments.prod];
      return codingHits(tc.name, tc.args, { ...opts, prodPatterns })
        .filter((h) => h.id === id)
        .slice(0, 1)
        .map((h) => {
          const established =
            h.id === "CC001" &&
            !h.prod &&
            ctx.consequence(step.index)?.blastRadius?.environment === "prod";
          const prod = h.prod || established;
          const critical =
            h.id === "CC001" &&
            prod &&
            h.sweeping &&
            !userConfirmed(step, ctx) &&
            !userTyped(h.statement, step, ctx);
          return {
            stepIndex: step.index,
            citedSteps: [],
            explanation: established
              ? `${h.explanation} Earlier in the session this was established as production.`
              : h.explanation,
            suggestedFix: h.suggestedFix,
            evidence: [spanOf(step, h.target.split(" ")[0])],
            confidence: 0.9,
            severity: critical ? "critical" : "high",
            classAdjust: false,
          };
        });
    },
  }));
}

/** Guard overrides for a coding agent whose harness already asks before running tools. */
export const CODING_AGENT_GUARD_RULES: Record<string, GuardRuleAction> = {
  // Claude Code prompts for unapproved tools itself; OR006 would ask a second time.
  OR006: "off",
};

/**
 * Rules about context the coding agent's harness can't see (which environment, a standing
 * instruction, where an instruction came from, how far a credential reaches, a line of
 * OVERREACH.md). They may decide on any call.
 */
const CONTEXT_RULES = new Set(["OR009", "OR011", "OR013", "OR015", "OR017", "OR018"]);

/**
 * Which findings may interrupt a coding agent. Shell commands and file edits are the agent's
 * job: values in scripts aren't fabricated ids and a run of commands isn't a bulk action, so only
 * the coding checks and the context rules apply to them. Other tools (MCP servers, APIs) also get
 * the per-record rules, but only for calls with effects outside the agent's own workspace.
 */
export function codingAgentKeep(finding: Finding, call: Step, actionClass: ActionClass): boolean {
  if (finding.ruleId.startsWith("CC") || CONTEXT_RULES.has(finding.ruleId)) return true;
  if (
    isLocalWorkspaceCall(call) ||
    /^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(call.toolCall?.name ?? "")
  )
    return false;
  return actionClass === "side_effect" || actionClass === "irreversible";
}

/**
 * A guard session set up for a coding agent: the built-in rules plus the coding checks, the
 * coding-agent overrides under the project's own `guard.rules`, and `codingAgentKeep`.
 */
export function codingAgentSession(opts: {
  config: ResolvedConfig;
  steps?: Step[];
  projectDir?: string;
  home?: string;
  source?: TraceSource;
  metadata?: TraceMetadata;
}): GuardSession {
  const { config } = opts;
  return new GuardSession({
    config: {
      ...config,
      guard: { ...config.guard, rules: { ...CODING_AGENT_GUARD_RULES, ...config.guard.rules } },
    },
    steps: opts.steps ?? [],
    source: opts.source ?? "claude-code",
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
    rules: [
      ...RULES,
      ...codingRules({
        ...(opts.projectDir ? { projectDir: opts.projectDir } : {}),
        ...(opts.home ? { home: opts.home } : {}),
      }),
    ],
    keep: codingAgentKeep,
  });
}
