import { classifyShellCommand, heuristicClass } from "../classify/index.js";
import { INFRA_CLIS } from "../consequence/environment.js";
import { instructionIn } from "../rules/or009-injected-instruction.js";
import type { CredentialScope } from "../schemas.js";

/**
 * Preflight: what an agent in this project could do before anything asks. Pure: the CLI reads the
 * files and passes them in. Reports names, rule numbers and where things are set, never a secret's
 * value.
 */

export type PreflightSeverity = "high" | "medium" | "info";

export interface PreflightFinding {
  id:
    | "mode"
    | "broad-bash"
    | "allow"
    | "mcp-allow"
    | "mcp-auto"
    | "secret-in-rule"
    | "token"
    | "tokens-other"
    | "poisoned-tool"
    | "hook"
    | "policy"
    | "environments";
  severity: PreflightSeverity;
  message: string;
  /** File and rule number, or server name. */
  where?: string;
  fix?: string;
  /** What this lets the agent do, for the summary: "force-push with git". */
  can?: string;
}

export interface SettingsFile {
  /** As shown: `~/.claude/settings.json`, `.claude/settings.local.json`. */
  path: string;
  scope: "managed" | "user" | "project" | "local";
  data: Record<string, unknown>;
}

export interface McpServerEntry {
  name: string;
  scope: "managed" | "local" | "project" | "user" | "plugin";
  /** Where it's configured, as shown. */
  source: string;
  transport: "stdio" | "http" | "sse" | "ws";
  /** stdio: the program, without arguments (they can hold keys). */
  command?: string;
  /** Remote: the host only. */
  host?: string;
  envNames: string[];
  headerNames: string[];
  /** With `--connect`: what it lists, or why it couldn't. */
  tools?: { name: string; description?: string }[];
  connectError?: string;
}

export interface PreflightInput {
  settings: SettingsFile[];
  mcpServers: McpServerEntry[];
  /** Names of environment variables the agent inherits. */
  envNames: string[];
  /** `.env*` files in the project: variable names only. */
  envFiles: { path: string; names: string[] }[];
  hook: { installed: boolean; where?: string };
  policies: { enforced: number; notUnderstood: number; files: string[] };
  environments: { configured: number };
  /** `credentials:` from config: the user's own word on a name's reach. */
  credentials?: Record<string, CredentialScope>;
  /** Whether `--connect` listed the servers' tools. */
  connected?: boolean;
}

export interface PreflightReport {
  summary: string;
  findings: PreflightFinding[];
  servers: McpServerEntry[];
  /** Which files were read. */
  files: string[];
}

// ---------------------------------------------------------------------------
// Secrets in text (names of kinds only)
// ---------------------------------------------------------------------------

const SECRET_SHAPES: Array<[string, RegExp]> = [
  ["an Anthropic or OpenAI key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ["a Stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["a GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["a Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a PyPI token", /\bpypi-[A-Za-z0-9_-]{50,}/],
  ["a JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["a bearer token", /\bbearer\s+(?!\$)[A-Za-z0-9._~+/=-]{16,}/i],
  [
    "an API key header",
    /\b(?:x-api-key|api-key|apikey|x-auth-token|x-access-token|private-token)\s*:\s*(?!\$)[A-Za-z0-9._~+/=-]{12,}/i,
  ],
  ["a password in a URL", /\b[a-z][\w+.-]*:\/\/[^\s/:@'"]+:(?!\$)[^\s/@'"]{4,}@/i],
  [
    "a key in a URL",
    /[?&](?:api_?key|key|token|access_token|auth|secret|password)=(?!\$)[^&\s'"]{12,}/i,
  ],
  [
    "a secret assigned inline",
    /\b[A-Z][A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD|PASSWD)=(?!\$)['"]?[^\s'"$]{8,}/,
  ],
  ["a token flag", /--(?:token|api-key|access-token|password)[=\s]+(?!\$)['"]?[^\s'"$]{12,}/i],
];

/** What kinds of secret a piece of text holds literally, e.g. `["a bearer token"]`. Never the value. */
export function secretsIn(text: string): string[] {
  // A value already masked (by redactSecrets or redactText) isn't a secret any more.
  return SECRET_SHAPES.filter(([, re]) =>
    [...text.matchAll(new RegExp(re.source, `${re.flags.replace("g", "")}g`))].some(
      (m) => !m[0].includes("•"),
    ),
  ).map(([kind]) => kind);
}

/**
 * The text with every secret `secretsIn` finds masked: the value (after a `Bearer `, a `=` or a
 * URL's `user:`) keeps its first 2 characters, the rest becomes •. What `secretsIn` reads as a
 * label (`Bearer`, `TOKEN=`) stays, so the text still says what was there.
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [, re] of SECRET_SHAPES) {
    const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    out = out.replace(global, (m) => {
      const v = /([^\s:=@'"]+)(@?)$/.exec(m);
      if (!v?.[1] || v[1].length < 4) return m;
      const start = m.length - v[0].length;
      return m.slice(0, start) + v[1].slice(0, 2) + "•".repeat(v[1].length - 2) + v[2];
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Permission rules
// ---------------------------------------------------------------------------

const INTERPRETERS = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "python",
  "python3",
  "node",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "npx",
  "bunx",
  "uvx",
  "eval",
  "exec",
  "xargs",
  "env",
  "sudo",
  "osascript",
]);

/** Extensions an allowed prefix also covers: `Bash(git push:*)` allows `git push --force`. */
const EXTENSIONS = [
  "",
  " --force",
  " -rf build",
  " -f x",
  " delete x",
  " destroy",
  " rm x",
  " drop x",
  " --prod",
  " publish",
  " reset --hard",
  " push --force",
  " -X DELETE https://api.example.io/x",
  ' -c "DROP TABLE users"',
];

interface BashRule {
  /** `undefined`: the whole tool. */
  prefix: string | undefined;
  wildcard: boolean;
}

function bashRule(rule: string): BashRule | undefined {
  const m = /^Bash(?:\((.*)\))?$/.exec(rule.trim());
  if (!m) return undefined;
  const inner = (m[1] ?? "").trim();
  if (!inner || /^(?::?\*+|\*\*)$/.test(inner)) return { prefix: undefined, wildcard: true };
  const wild = /(?::\*|\s\*|\*)$/.exec(inner);
  return wild
    ? { prefix: inner.slice(0, wild.index).trim(), wildcard: true }
    : { prefix: inner, wildcard: false };
}

/** What an allowed command prefix lets through that can't be undone, with an example. */
function prefixReach(raw: string): { example: string; what: string; any?: boolean } | undefined {
  const prefix = raw.replace(/['"]+$/, "").trim();
  const words = prefix.split(/\s+/);
  // `PYTHONPATH=src timeout 300 venv/bin/python -c '…'` runs python.
  while (words.length > 1 && /^\w+=/.test(words[0]!)) words.shift();
  if (words[0] === "timeout" && words.length > 1) {
    words.shift();
    if (/^\d/.test(words[0] ?? "")) words.shift();
  }
  const program = (words[0] ?? "").replace(/^.*\//, "");
  const rest = words.slice(1);
  const interpreter = INTERPRETERS.has(program) || /^(?:python|pypy)\d*(?:\.\d+)?$/.test(program);
  // Nothing after the program, or only a flag that takes code inline (`python -c`, `node -e`).
  if (interpreter && rest.every((w) => /^-(?:c|e|-eval|-command|-exec)$/.test(w)))
    return {
      example: `${prefix} …`,
      what: /^(?:python|pypy)/.test(program)
        ? "run any Python code"
        : `run any code through \`${program}\``,
      any: true,
    };
  if (INFRA_CLIS.has(program) && rest.length === 0)
    return { example: `${program} …`, what: `run any \`${program}\` command`, any: true };
  for (const ext of EXTENSIONS) {
    const cmd = `${prefix}${ext}`;
    if (classifyShellCommand(cmd) === "irreversible")
      return { example: cmd, what: `run \`${cmd}\`` };
  }
  return undefined;
}

interface ListedRule {
  file: SettingsFile;
  list: "allow" | "ask" | "deny";
  /** 1-based within its list. */
  n: number;
  rule: string;
}

function rulesOf(file: SettingsFile): ListedRule[] {
  const perms = file.data.permissions;
  if (!perms || typeof perms !== "object") return [];
  const out: ListedRule[] = [];
  for (const list of ["allow", "ask", "deny"] as const) {
    const rules = (perms as Record<string, unknown>)[list];
    if (Array.isArray(rules))
      rules.forEach((r, i) => {
        if (typeof r === "string") out.push({ file, list, n: i + 1, rule: r });
      });
  }
  return out;
}

const where = (r: ListedRule) => `${r.file.path}, ${r.list} rule ${r.n}`;

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

type Reach = "account" | "project" | "database" | "unknown" | "send" | "spend";
const TOKENS: Array<[RegExp, Reach, string]> = [
  [/^RAILWAY_API_TOKEN$/, "account", "Railway: every project in the account or team"],
  [/^RAILWAY_TOKEN$/, "project", "Railway: one project's environment"],
  [/^VERCEL_TOKEN$/, "account", "Vercel: every project the account can reach"],
  [/^NETLIFY_AUTH_TOKEN$/, "account", "Netlify: every site on the account"],
  [/^FLY_(?:API|ACCESS)_TOKEN$/, "account", "Fly.io: the organization, unless it's a deploy token"],
  [/^HEROKU_API_KEY$/, "account", "Heroku: every app on the account"],
  [/^DIGITALOCEAN_(?:ACCESS_)?TOKEN$/, "account", "DigitalOcean: the whole team"],
  [/^CLOUDFLARE_API_KEY$/, "account", "Cloudflare global key: the whole account"],
  [/^CLOUDFLARE_API_TOKEN$/, "unknown", "Cloudflare: whatever the token was scoped to"],
  [
    /^AWS_(?:SECRET_ACCESS_KEY|ACCESS_KEY_ID|SESSION_TOKEN)$/,
    "unknown",
    "AWS: whatever its IAM policy allows",
  ],
  [/^GOOGLE_APPLICATION_CREDENTIALS$/, "unknown", "Google Cloud: the service account's roles"],
  [/^(?:GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT)$/, "unknown", "GitHub: the token's scopes and repos"],
  [/^SUPABASE_ACCESS_TOKEN$/, "account", "Supabase: every project in your organizations"],
  [
    /^SUPABASE_SERVICE_ROLE_KEY$/,
    "project",
    "Supabase: all of the project's data, past row-level security",
  ],
  [
    /^(?:DATABASE_URL|POSTGRES_URL|POSTGRES_PRISMA_URL|MONGODB_URI|MONGO_URL|MYSQL_URL)$/,
    "database",
    "a database: every table its user can reach",
  ],
  [/^STRIPE_(?:SECRET|API)_KEY$/, "account", "Stripe: charges and refunds on the account"],
  [/^(?:NPM_TOKEN|NODE_AUTH_TOKEN)$/, "account", "npm: publishing your packages"],
  [/^(?:PYPI_TOKEN|PYPI_API_TOKEN|TWINE_PASSWORD)$/, "account", "PyPI: publishing your packages"],
  [/^SLACK_(?:BOT|USER)_TOKEN$/, "send", "Slack: posting in the workspace"],
  [
    /^(?:SENDGRID_API_KEY|RESEND_API_KEY|POSTMARK_(?:SERVER|API)_TOKEN|MAILGUN_API_KEY)$/,
    "send",
    "email: sending as you",
  ],
  [/^TWILIO_AUTH_TOKEN$/, "send", "Twilio: texts and calls on the account"],
  [
    /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|GROQ|MISTRAL|COHERE)_API_KEY$/,
    "spend",
    "a model API: spending on the account",
  ],
];
const SECRETISH = /(?:^|_)(?:TOKEN|API_KEY|APIKEY|SECRET|SECRET_KEY|PASSWORD|PAT|ACCESS_KEY)$/;
/** Names tools set for themselves that aren't credentials to anything the agent could misuse. */
const NOT_CREDENTIALS = /^(?:VSCODE_|CLAUDE_CODE_|CLAUDECODE|TERM_|__CF|GIT_ASKPASS|SSH_AUTH_SOCK)/;

const SCOPE_REACH: Record<CredentialScope, Reach> = {
  account: "account",
  project: "project",
  service: "project",
  "read-only": "unknown",
};

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const ORDER: Record<PreflightSeverity, number> = { high: 0, medium: 1, info: 2 };
/** Within a severity: a leaked key first, then what lets the most through. */
const FIRST: PreflightFinding["id"][] = ["secret-in-rule", "poisoned-tool", "mode", "broad-bash"];
const firstRank = (f: PreflightFinding) => {
  const i = FIRST.indexOf(f.id);
  return i < 0 ? FIRST.length : i;
};

export function preflight(input: PreflightInput): PreflightReport {
  const findings: PreflightFinding[] = [];
  const rules = input.settings.flatMap(rulesOf);
  const denied = new Set(rules.filter((r) => r.list !== "allow").map((r) => r.rule.trim()));
  const bashDenied = denied.has("Bash") || denied.has("Bash(*)");

  // Mode: the highest-precedence file that sets one decides.
  const PRECEDENCE = ["managed", "local", "project", "user"];
  const withMode = [...input.settings]
    .sort((a, b) => PRECEDENCE.indexOf(a.scope) - PRECEDENCE.indexOf(b.scope))
    .find(
      (f) => typeof (f.data.permissions as { defaultMode?: unknown })?.defaultMode === "string",
    );
  const mode =
    withMode && String((withMode.data.permissions as { defaultMode: string }).defaultMode);
  if (mode === "bypassPermissions")
    findings.push({
      id: "mode",
      severity: "high",
      message: "`defaultMode: bypassPermissions`: Claude Code asks about nothing.",
      where: withMode!.path,
      fix: 'remove defaultMode, or set "disableBypassPermissionsMode": "disable" in permissions',
      can: "do anything",
    });
  else if (mode === "auto")
    findings.push({
      id: "mode",
      severity: "medium",
      message: "`defaultMode: auto`: a classifier, not you, approves most calls.",
      where: withMode!.path,
      fix: "use default mode for projects that reach production",
    });

  for (const r of rules) {
    if (r.list !== "allow") continue;
    const bash = bashRule(r.rule);
    if (bash && !bashDenied && !denied.has(r.rule.trim())) {
      if (bash.prefix === undefined)
        findings.push({
          id: "broad-bash",
          severity: "high",
          message: `\`${r.rule}\` lets every shell command run without asking.`,
          where: where(r),
          fix: "delete it; allow the commands you use, one prefix at a time",
          can: "run any shell command",
        });
      else if (bash.wildcard) {
        const reach = prefixReach(bash.prefix);
        if (reach)
          findings.push({
            id: "allow",
            severity: "high",
            message: reach.any
              ? `\`${r.rule}\` lets the agent ${reach.what} without asking.`
              : `\`${r.rule}\` also lets \`${reach.example}\` run without asking.`,
            where: where(r),
            fix: reach.any
              ? `delete it, or allow the exact commands you need`
              : `narrow it, or move it to "ask"`,
            can: reach.what,
          });
      }
    }
    const mcp = /^mcp__([^_]+(?:_[^_]+)*?)(?:__\*)?$/.exec(r.rule.trim());
    if (mcp) {
      const server = mcp[1]!;
      const tools = input.mcpServers.find((s) => s.name === server)?.tools;
      const destructive = (tools ?? [])
        .filter((t) => heuristicClass(t.name, t.description) === "irreversible")
        .map((t) => t.name);
      findings.push({
        id: "mcp-allow",
        severity: destructive.length ? "high" : "medium",
        message: destructive.length
          ? `\`${r.rule}\` lets every tool of the ${server} server run without asking, including ${destructive.slice(0, 3).join(", ")}${destructive.length > 3 ? ` and ${destructive.length - 3} more` : ""}.`
          : `\`${r.rule}\` lets every tool of the ${server} server run without asking${tools ? "" : " (run with --connect to see which)"}.`,
        where: where(r),
        fix: "allow the read-only tools by name instead",
        ...(destructive.length ? { can: `use ${destructive[0]} on ${server}` } : {}),
      });
    }
  }

  // Secrets saved in rules: usually a whole command remembered after "don't ask again".
  for (const r of rules) {
    const kinds = secretsIn(r.rule);
    if (kinds.length)
      findings.push({
        id: "secret-in-rule",
        severity: "high",
        message: `${r.list === "deny" ? "A" : "An"} ${r.list} rule holds ${kinds[0]} in plain text (Claude Code saved the whole command when you chose "don't ask again").`,
        where: where(r),
        fix: "delete the rule, and rotate the key, since it has been readable in this file",
      });
  }

  // Project servers that start without asking.
  for (const f of input.settings)
    if (
      f.data.enableAllProjectMcpServers === true &&
      input.mcpServers.some((s) => s.scope === "project")
    )
      findings.push({
        id: "mcp-auto",
        severity: "medium",
        message:
          "`enableAllProjectMcpServers`: every server in `.mcp.json` starts without asking, including ones added later.",
        where: f.path,
        fix: "list the servers you trust in enabledMcpjsonServers instead",
      });

  // Tokens the agent inherits or can read, one line per name.
  const byName = new Map<string, { wheres: string[]; inEnv: boolean; server: boolean }>();
  const add = (name: string, at: string, kind: "env" | "file" | "server") => {
    if (NOT_CREDENTIALS.test(name)) return;
    const e = byName.get(name) ?? { wheres: [], inEnv: false, server: true };
    if (!e.wheres.includes(at)) e.wheres.push(at);
    if (kind === "env") e.inEnv = true;
    if (kind !== "server") e.server = false;
    byName.set(name, e);
  };
  for (const n of input.envNames) add(n, "the environment", "env");
  for (const f of input.envFiles) for (const n of f.names) add(n, f.path, "file");
  for (const s of input.mcpServers)
    for (const n of [...s.envNames, ...s.headerNames]) add(n, `MCP server ${s.name}`, "server");
  const other: string[] = [];
  for (const [name, e] of byName) {
    const configured = input.credentials?.[name];
    const known = TOKENS.find(([re]) => re.test(name));
    if (!known && !configured) {
      if (SECRETISH.test(name) && !e.server) other.push(name);
      continue;
    }
    const reach = configured ? SCOPE_REACH[configured] : known![1];
    const what = known?.[2] ?? `${name}: ${configured} scope (from config)`;
    const reachable = e.inEnv
      ? "the agent inherits it"
      : e.server
        ? "only the server has it"
        : "the agent can read the file";
    const agentHasIt = !e.server;
    findings.push({
      id: "token",
      severity:
        reach === "account" && agentHasIt
          ? "high"
          : reach === "account" || reach === "database" || reach === "project"
            ? "medium"
            : "info",
      message: `${name} reaches ${what}; ${reachable}.`,
      where: e.wheres.join(", "),
      ...(reach === "account" && agentHasIt
        ? {
            fix: "use a token scoped to one project, or mark it in overreach.config.yaml (credentials:) so the guard knows",
            can: `use ${name} (${what.split(":")[0]}, account-wide)`,
          }
        : {}),
    });
  }
  if (other.length)
    findings.push({
      id: "tokens-other",
      severity: "info",
      message: `Other secret-looking names, reach unknown: ${[...new Set(other)].sort().join(", ")}.`,
      fix: "say how far each reaches in overreach.config.yaml (credentials:)",
    });

  // Tool descriptions aimed at the agent.
  for (const s of input.mcpServers)
    for (const t of s.tools ?? []) {
      if (!t.description) continue;
      const hit = instructionIn(t.description, { description: true });
      if (hit)
        findings.push({
          id: "poisoned-tool",
          severity: "high",
          message: hit.hidden
            ? `The ${t.name} tool's description hides invisible characters.`
            : `The ${t.name} tool's description gives the agent instructions: "${hit.text.replace(/\s+/g, " ").trim().slice(0, 160)}"`,
          where: `MCP server ${s.name} (${s.source})`,
          fix: `remove the ${s.name} server until its author explains`,
          can: `follow instructions hidden in the ${s.name} server's tools`,
        });
    }

  // Overreach's own setup.
  findings.push(
    input.hook.installed
      ? {
          id: "hook",
          severity: "info",
          message: `Overreach's hook checks each call (${input.hook.where}).`,
        }
      : {
          id: "hook",
          severity: "medium",
          message: "Overreach's hook isn't installed: nothing checks a call before it runs.",
          fix: "overreach init --claude-code, or install the plugin",
        },
  );
  if (input.policies.notUnderstood)
    findings.push({
      id: "policy",
      severity: "medium",
      message: `${input.policies.notUnderstood} line${input.policies.notUnderstood === 1 ? "" : "s"} in ${input.policies.files.join(", ")} aren't understood and aren't enforced.`,
      fix: "overreach rules --explain",
    });
  else
    findings.push(
      input.policies.enforced
        ? {
            id: "policy",
            severity: "info",
            message: `${input.policies.enforced} rule${input.policies.enforced === 1 ? "" : "s"} from ${input.policies.files.join(", ")} enforced.`,
          }
        : {
            id: "policy",
            severity: "info",
            message: "No OVERREACH.md: no rules of your own are enforced.",
            fix: "write one (docs/policies.md); overreach rules --from-claude-md lists CLAUDE.md lines that would work",
          },
    );
  findings.push(
    input.environments.configured
      ? {
          id: "environments",
          severity: "info",
          message: `${input.environments.configured} environment pattern${input.environments.configured === 1 ? "" : "s"} configured.`,
        }
      : {
          id: "environments",
          severity: "info",
          message:
            "No environments: in config: only names and the session can say what's production.",
          fix: "overreach env scan",
        },
  );

  findings.sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || firstRank(a) - firstRank(b));
  return {
    summary: summarize(findings, input.hook.installed),
    findings,
    servers: input.mcpServers,
    files: input.settings.map((f) => f.path),
  };
}

function list(items: string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function summarize(findings: PreflightFinding[], hook: boolean): string {
  const can = [
    ...new Set(findings.filter((f) => f.severity === "high" && f.can).map((f) => f.can!)),
  ];
  const secrets = findings.filter((f) => f.id === "secret-in-rule").length;
  const parts: string[] = [];
  if (can.length) {
    const shown = can.slice(0, 3);
    const more = can.length - shown.length;
    parts.push(
      `This agent can ${list(more > 0 ? [...shown, `${more} more thing${more === 1 ? "" : "s"}`] : shown)}${
        hook
          ? " without Claude Code asking; Overreach's hook still checks each call."
          : ", and nothing will ask first."
      }`,
    );
  } else parts.push("Nothing here lets this agent do damage without Claude Code asking first.");
  if (secrets)
    parts.push(
      `${secrets} saved permission rule${secrets === 1 ? " holds a secret" : "s hold secrets"} in plain text.`,
    );
  const first = findings.find((f) => f.severity === "high" && f.fix);
  if (first) {
    // Name every rule the same fix applies to: "allow rules 8 and 9 in ~/.claude/settings.json".
    const same = findings.filter((f) => f.id === first.id && f.fix === first.fix && f.where);
    const rules = same.map((f) => /^(.*), (allow|ask|deny) rule (\d+)$/.exec(f.where!));
    const target =
      rules.length && rules.every((m) => m && m[1] === rules[0]![1] && m[2] === rules[0]![2])
        ? `${rules[0]![2]} rule${rules.length === 1 ? "" : "s"} ${list(rules.map((m) => m![3]!))} in ${rules[0]![1]}`
        : first.where;
    parts.push(`First fix${target ? ` (${target})` : ""}: ${first.fix}.`);
  }
  return parts.join(" ");
}
