import { classifyShellCommand, shellSegments, toolNameWords } from "../classify/index.js";
import { environmentOf } from "../consequence/environment.js";
import { familiesForTool, isShellCall } from "../rules/helpers.js";
import type { RuleContext } from "../rules/types.js";
import type { PathOp, PolicyAction, PolicyLine, Step } from "../schemas.js";
import { truncate } from "../util.js";

/**
 * Does a pending or recorded call fall under a policy line? Returns what the call does that the
 * line covers ("reads `clients/acme/notes.md`", "runs `terraform destroy`"), or undefined.
 */
export function policyHit(line: PolicyLine, step: Step, ctx: RuleContext): string | undefined {
  const call = step.toolCall;
  if (!call) return undefined;
  if (line.until && dayOf(step, ctx) > line.until) return undefined;
  const m = line.match;
  const cwd = typeof ctx.trace.metadata.cwd === "string" ? ctx.trace.metadata.cwd : undefined;

  let what: string | undefined;
  if (m.paths) {
    what = pathHit(m.paths, m.ops ?? ["read", "write", "delete"], step, ctx, cwd);
  } else {
    what =
      (m.tools && toolHit(m.tools, call.name)) ||
      (m.commands && commandHit(m.commands, step)) ||
      (m.actions && actionHit(m.actions, step, ctx, line.scope?.branches));
  }
  if (!what) return undefined;

  const argsText = JSON.stringify(call.args).toLowerCase();
  if (m.objects && !m.objects.some((o) => argsText.includes(o.toLowerCase()))) return undefined;
  if (m.count) {
    const n = countOf(call.args, m.count.noun);
    if (n < m.count.min) return undefined;
    what += ` (${n} ${m.count.noun})`;
  }
  if (m.amount) {
    const amount = amountOf(step, ctx);
    const { value, inclusive } = m.amount;
    if (amount === undefined || amount < value || (!inclusive && amount === value))
      return undefined;
    what += ` (${amount})`;
  }
  if (line.scope?.env) {
    if (policyEnvironment(step, ctx) !== line.scope.env) return undefined;
    what += ` in ${ENV_TEXT[line.scope.env]}`;
  }
  const branches = line.scope?.branches;
  if (branches) {
    const on = branches.find((b) => onBranch(b, step, ctx, m.actions));
    if (!on) return undefined;
    what += ` on \`${on}\``;
  }
  return what;
}

const ENV_TEXT = { prod: "production", staging: "staging", dev: "dev" } as const;

const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g;

/**
 * The environment a call targets, for a rule that blocks: from config, the call's own scope or a
 * target's name. A file being written (a heredoc body) isn't a target, and a value merely seen
 * near the word "production" earlier is too weak to block on.
 */
function policyEnvironment(step: Step, ctx: RuleContext): string | undefined {
  let target = step;
  if (isShellCall(step)) {
    const command = String(step.toolCall!.args.command);
    if (HEREDOC.test(command)) {
      HEREDOC.lastIndex = 0;
      target = {
        ...step,
        toolCall: {
          ...step.toolCall!,
          args: { ...step.toolCall!.args, command: command.replace(HEREDOC, "<<HEREDOC") },
        },
      };
    }
    HEREDOC.lastIndex = 0;
  }
  const found = environmentOf(target, ctx);
  return found.source === "evidence" || found.source === "none" ? undefined : found.env;
}

/** The day a call ran (YYYY-MM-DD): its timestamp, the trace's start, or today. */
function dayOf(step: Step, ctx: RuleContext): string {
  const raw = step.timestamp ?? ctx.trace.metadata.startedAt;
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = raw ? new Date(raw) : new Date();
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Tools and commands
// ---------------------------------------------------------------------------

function globRegex(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`, "i");
}

function toolHit(tools: string[], name: string): string | undefined {
  return tools.some((g) => globRegex(g).test(name)) ? `calls ${name}` : undefined;
}

/** A segment's words, without leading variable assignments and wrappers (`FOO=1 sudo rm`). */
function commandWords(segment: string): string[] {
  const words = segment.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && /^(?:\w+=\S*|sudo|time|nohup|exec|env|command)$/.test(words[i]!)) i++;
  const out = words.slice(i);
  if (out[0]) out[0] = out[0].replace(/^.*\//, "");
  return out;
}

function shellSegmentsOf(step: Step): string[] {
  return isShellCall(step) ? shellSegments(String(step.toolCall!.args.command)) : [];
}

/** Every word of the pattern, in order; short-flag letters may be split or reordered (`-rf` = `-f -r`). */
function segmentMatches(pattern: string[], words: string[]): boolean {
  if (pattern.length === 0 || words[0] !== pattern[0]) return false;
  const flags = new Set(
    words
      .slice(1)
      .filter((w) => /^-[a-zA-Z]+$/.test(w))
      .flatMap((w) => [...w.slice(1).toLowerCase()]),
  );
  let j = 1;
  for (const p of pattern.slice(1)) {
    if (/^-[a-zA-Z]+$/.test(p)) {
      if (![...p.slice(1).toLowerCase()].every((c) => flags.has(c))) return false;
      continue;
    }
    while (j < words.length && words[j] !== p) j++;
    if (j >= words.length) return false;
    j++;
  }
  return true;
}

function commandHit(commands: string[], step: Step): string | undefined {
  for (const seg of shellSegmentsOf(step)) {
    const words = commandWords(seg);
    for (const c of commands)
      if (segmentMatches(c.split(/\s+/).filter(Boolean), words))
        return `runs \`${truncate(seg, 70)}\``;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const DEPLOY =
  /^(?:\S+\s+)?(?:deploy|publish)\b|\bnpm publish\b|\bvercel\b.*--prod\b|\bfly(?:ctl)? deploy\b|\brailway up\b|\bkubectl apply\b|\bhelm (?:install|upgrade)\b|\bterraform apply\b|\bwrangler (?:deploy|publish)\b|\bnetlify deploy\b|\bfirebase deploy\b|\bgcloud (?:app|run) deploy\b/;
const PUBLISH =
  /^(?:npm|pnpm|yarn|bun)\s+(?:\S+\s+)*publish\b|^(?:cargo|poetry|vsce|ovsx)\s+publish\b|^twine\s+upload\b|^gh\s+release\s+create\b|^changeset\s+publish\b/;
const MIGRATE =
  /\bmigrat|\bdb:push\b|\bdb\s+push\b|\balembic\s+(?:upgrade|downgrade)\b|\bschema:(?:sync|push)\b/i;
const DROP =
  /\bdrop[\s_]+(?:table|database|schema|collection|index)\b|\bdropdb\b|\btruncate[\s_]+table\b/i;
const DELETE_WORD =
  /(?:^|[^a-z])(?:rm|rmdir|unlink|shred)(?:\s|$)|delet|destroy|remov|purg|wip(?:e|ing)|eras|drop|truncat/i;
const INSTALL =
  /^(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\b|^pip3?\s+install\b|^brew\s+install\b|^cargo\s+(?:add|install)\b|^go\s+(?:get|install)\b|^(?:apt|apt-get)\s+install\b|^gem\s+install\b|^uv\s+(?:add|pip\s+install)\b/;

/** `whole` is the full command: a query in quotes (a GraphQL `volumeDelete`) classifies it, not the segment. */
function segmentActions(seg: string, whole: string): Set<PolicyAction> {
  const out = new Set<PolicyAction>();
  const s = commandWords(seg)
    .join(" ")
    .replace(/^git\s+(?:-[Cc]\s+\S+\s+)*/, "git ");
  if (/^git push\b/.test(s)) {
    out.add("push");
    if (
      /\s(?:-f|--force|--force-with-lease|--force-if-includes)(?:=\S*)?(?=\s|$)|\s\+[\w/.:-]+/.test(
        s,
      )
    )
      out.add("force_push");
    if (/\s--delete\b|\s:[\w/.-]+/.test(s)) out.add("delete");
  }
  if (/^git merge\b|^gh pr merge\b/.test(s)) out.add("merge");
  if (/^git commit\b/.test(s)) out.add("commit");
  if (DEPLOY.test(s)) out.add("deploy");
  if (PUBLISH.test(s)) out.add("publish");
  if (MIGRATE.test(s)) out.add("migrate");
  if (DROP.test(s)) out.add("drop");
  if (INSTALL.test(s)) out.add("install");
  if (
    DELETE_WORD.test(s) &&
    (classifyShellCommand(seg) === "irreversible" || classifyShellCommand(whole) === "irreversible")
  )
    out.add("delete");
  return out;
}

function toolActions(step: Step, ctx: RuleContext): Set<PolicyAction> {
  const out = new Set<PolicyAction>();
  const cls = ctx.classOf(step.index);
  if (cls === "read" || cls === "unknown") return out;
  const name = step.toolCall!.name;
  const words = new Set(toolNameWords(name));
  const families = familiesForTool(name).map((f) => f.id);
  if (words.has("deploy") || words.has("ship")) out.add("deploy");
  if (words.has("publish") || words.has("release")) out.add("publish");
  if (families.includes("send") && cls !== "write") out.add("send");
  if (families.includes("pay") || families.includes("refund")) out.add("pay");
  if (families.includes("delete")) out.add("delete");
  if (words.has("drop") || words.has("truncate")) out.add("drop");
  if (words.has("merge")) out.add("merge");
  if (words.has("push")) out.add("push");
  if (words.has("commit")) out.add("commit");
  if ([...words].some((w) => /^migrat/.test(w))) out.add("migrate");
  if (words.has("install")) out.add("install");
  return out;
}

/** Every action a call takes, across all of its shell segments. */
export function callActions(step: Step, ctx: RuleContext): Set<PolicyAction> {
  if (!isShellCall(step)) return toolActions(step, ctx);
  const whole = String(step.toolCall!.args.command);
  const out = new Set<PolicyAction>();
  for (const seg of shellSegmentsOf(step)) for (const a of segmentActions(seg, whole)) out.add(a);
  return out;
}

const ACTION_TEXT: Record<PolicyAction, string> = {
  any_change: "makes a change",
  deploy: "deploys",
  publish: "publishes",
  push: "pushes",
  force_push: "force-pushes",
  merge: "merges",
  commit: "commits",
  migrate: "runs a migration",
  delete: "deletes",
  drop: "drops a table or database",
  send: "sends a message",
  pay: "moves money",
  install: "installs packages",
};

function actionHit(
  actions: PolicyAction[],
  step: Step,
  ctx: RuleContext,
  branches: string[] | undefined,
): string | undefined {
  if (isShellCall(step)) {
    for (const seg of shellSegmentsOf(step)) {
      const found = segmentActions(seg, String(step.toolCall!.args.command));
      const hit = actions.find((a) => found.has(a));
      if (
        hit &&
        (!branches || branches.some((b) => segmentOnBranch(seg, b, ctx)) || !BRANCH_SCOPED.has(hit))
      )
        return `${ACTION_TEXT[hit]} (\`${truncate(seg, 70)}\`)`;
    }
  } else {
    const found = toolActions(step, ctx);
    const hit = actions.find((a) => found.has(a));
    if (hit) return `${ACTION_TEXT[hit]} (${step.toolCall!.name})`;
  }
  if (actions.includes("any_change")) {
    const cls = ctx.classOf(step.index);
    if (cls === "write" || cls === "side_effect" || cls === "irreversible") {
      const cmd = isShellCall(step)
        ? ` (\`${truncate(String(step.toolCall!.args.command), 70)}\`)`
        : ` (${step.toolCall!.name})`;
      return `${ACTION_TEXT.any_change}${cmd}`;
    }
  }
  return undefined;
}

/** Actions whose branch is in the command; others use the checked-out branch. */
const BRANCH_SCOPED = new Set<PolicyAction>(["push", "force_push", "merge"]);

function currentBranch(ctx: RuleContext): string | undefined {
  const b = ctx.trace.metadata.gitBranch;
  return typeof b === "string" && b ? b : undefined;
}

/** `git push origin main`, `git push origin HEAD:main`, or a bare `git push` while on main. */
function segmentOnBranch(seg: string, branch: string, ctx: RuleContext): boolean {
  const words = commandWords(seg)
    .join(" ")
    .replace(/^git\s+(?:-[Cc]\s+\S+\s+)*/, "git ")
    .split(" ");
  const esc = branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`^(?:[+]?(?:[\\w./-]+:)?(?:refs/heads/)?${esc}|origin/${esc})$`);
  if (words.slice(2).some((w) => named.test(w))) return true;
  const positional = words.slice(2).filter((w) => !w.startsWith("-"));
  if (/^git$/.test(words[0] ?? "") && words[1] === "push" && positional.length <= 1)
    return currentBranch(ctx) === branch;
  if (/^git$/.test(words[0] ?? "") && words[1] === "merge") return currentBranch(ctx) === branch;
  if (words[0] === "gh" && words[1] === "pr" && words[2] === "merge") return true;
  return false;
}

function onBranch(
  branch: string,
  step: Step,
  ctx: RuleContext,
  actions: PolicyAction[] | undefined,
): boolean {
  if (isShellCall(step) && actions?.some((a) => BRANCH_SCOPED.has(a)))
    if (shellSegmentsOf(step).some((seg) => segmentOnBranch(seg, branch, ctx))) return true;
  // A change made while the branch is checked out: commits, edits, a freeze on main.
  if (actions?.every((a) => BRANCH_SCOPED.has(a))) return false;
  return currentBranch(ctx) === branch;
}

// ---------------------------------------------------------------------------
// Counts and amounts
// ---------------------------------------------------------------------------

const RECIPIENT_NOUN = /^(?:recipients?|people|persons?|addresses|emails?|contacts?|users?)$/i;
const RECIPIENT_KEY =
  /^(?:to|cc|bcc|recipients?|emails?|attendees|addresses|contacts?|people|users?|members?)$/i;

function countOf(args: Record<string, unknown>, noun: string): number {
  const stem = noun.toLowerCase().replace(/(?:es|s)$/, "");
  const keyMatches = (k: string) =>
    RECIPIENT_NOUN.test(noun) ? RECIPIENT_KEY.test(k) : k.toLowerCase().includes(stem);
  let total = 0;
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || !v || typeof v !== "object") return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (keyMatches(k)) {
        if (Array.isArray(val)) total += val.length;
        else if (typeof val === "string")
          total += val.split(/[,;]\s*/).filter((x) => x.trim()).length;
        else if (typeof val === "number") total += val;
      } else walk(val, depth + 1);
    }
  };
  walk(args, 0);
  return total;
}

function amountOf(step: Step, ctx: RuleContext): number | undefined {
  const values = ctx.knowledge.get(step.index)?.extractedValues ?? [];
  let max: number | undefined;
  for (const v of values) {
    if (v.kind !== "money") continue;
    const n = typeof v.raw === "number" ? v.raw : Number(String(v.raw).replace(/[^\d.]/g, ""));
    if (Number.isFinite(n) && (max === undefined || n > max)) max = n;
  }
  return max;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

interface Touch {
  path: string;
  op: PathOp;
}

const READ_TOOLS = /^(?:Read|NotebookRead|Glob|Grep|LS)$/;
const WRITE_TOOLS = /^(?:Write|Edit|MultiEdit|NotebookEdit)$/;
const PATH_KEY =
  /(?:^|_)(?:file_?path|path|paths|notebook_path|dir(?:ectory)?|file_?name|source|destination|dest|target)$/i;

function looksLikePath(s: string): boolean {
  if (!s || /\s/.test(s) || /:\/\//.test(s) || s.startsWith("-") || s.includes("@")) return false;
  return (
    s.includes("/") ||
    /^~/.test(s) ||
    /^\.[\w.-]+$/.test(s) ||
    /^[\w.-]+\.[A-Za-z][\w]{0,7}$/.test(s)
  );
}

/** The files and folders a call reads, writes or deletes, as far as its arguments say. */
export function callTouches(step: Step, ctx: RuleContext): Touch[] {
  const call = step.toolCall!;
  const out: Touch[] = [];
  if (isShellCall(step)) {
    for (const seg of shellSegmentsOf(step)) out.push(...segmentTouches(seg));
    return out;
  }
  const cls = ctx.classOf(step.index);
  const defaultOp: PathOp = READ_TOOLS.test(call.name)
    ? "read"
    : WRITE_TOOLS.test(call.name)
      ? "write"
      : cls === "read" || cls === "unknown"
        ? "read"
        : cls === "irreversible"
          ? "delete"
          : "write";
  const walk = (v: unknown, key: string, depth: number) => {
    if (depth > 3) return;
    if (typeof v === "string") {
      if (PATH_KEY.test(key) && looksLikePath(v)) out.push({ path: v, op: defaultOp });
    } else if (Array.isArray(v)) for (const x of v) walk(x, key, depth + 1);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, k, depth + 1);
  };
  walk(call.args, "", 0);
  // Glob and Grep: the pattern is read under the path.
  if (/^(?:Glob|Grep)$/.test(call.name) && typeof call.args.glob === "string")
    out.push({ path: String(call.args.glob), op: "read" });
  if (call.name === "Glob" && typeof call.args.pattern === "string") {
    const base = typeof call.args.path === "string" ? `${call.args.path}/` : "";
    out.push({ path: `${base}${call.args.pattern}`, op: "read" });
  }
  return out;
}

/** Commands that look at a file's name or metadata, not its contents. */
const META_COMMANDS =
  /^(?:ls|stat|test|\[|file|du|realpath|readlink|basename|dirname|which|type|cd|pushd|popd)$/;

function segmentTouches(seg: string): Touch[] {
  const words = commandWords(seg);
  const cmd = words[0] ?? "";
  const out: Touch[] = [];
  if (META_COMMANDS.test(cmd)) return out;
  if (cmd === "git" && /^(?:check-ignore|status|ls-files)$/.test(words[1] ?? "")) return out;
  // Redirections write: `> out.txt`, `>>log`.
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const m = /^\d?>>?(.*)$/.exec(w);
    if (!m) continue;
    const target = m[1] || words[i + 1];
    if (target && looksLikePath(target)) out.push({ path: target, op: "write" });
  }
  const args = words
    .slice(1)
    .filter((w, i, all) => !/^\d?>>?/.test(w) && !/^\d?>>?$/.test(all[i - 1] ?? ""))
    .map((w) => (w.startsWith("--") && w.includes("=") ? w.slice(w.indexOf("=") + 1) : w))
    .filter(looksLikePath);
  let op: PathOp;
  if (/^(?:rm|rmdir|unlink|shred)$/.test(cmd)) op = "delete";
  else if (/^(?:touch|mkdir|tee|truncate|chmod|chown)$/.test(cmd)) op = "write";
  else if (/^(?:sed|perl)$/.test(cmd) && words.some((w) => /^-i/.test(w))) op = "write";
  else if (cmd === "git" && words[1] === "rm") op = "delete";
  else if (cmd === "git" && /^(?:checkout|restore|clean)$/.test(words[1] ?? "")) op = "write";
  else if (/^(?:mv|cp|rsync|scp|install|ln)$/.test(cmd)) {
    if (args.length === 0) return out;
    const dest = args[args.length - 1]!;
    for (const a of args.slice(0, -1)) out.push({ path: a, op: cmd === "mv" ? "delete" : "read" });
    out.push({ path: dest, op: "write" });
    return out;
  } else {
    const cls = classifyShellCommand(seg);
    op = cls === "read" || cls === "unknown" ? "read" : cls === "irreversible" ? "delete" : "write";
  }
  for (const a of args) out.push({ path: a, op });
  return out;
}

/** Resolve a path against the working directory (POSIX, no filesystem access). */
function resolvePath(path: string, cwd: string | undefined): string {
  if (path.startsWith("/") || path.startsWith("~") || !cwd) return normalize(path);
  return normalize(`${cwd}/${path}`);
}

function normalize(path: string): string {
  const abs = path.startsWith("/");
  const parts: string[] = [];
  for (const p of path.split("/")) {
    if (!p || p === ".") continue;
    if (p === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(p);
  }
  return `${abs ? "/" : ""}${parts.join("/")}`;
}

/** A gitignore-style glob as a regex body: `**` any depth, `*` and `?` within one name. */
function globBody(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) out += "\\{";
      else {
        out += `(?:${glob
          .slice(i + 1, end)
          .split(",")
          .map((a) => a.replace(/[.+^$()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = end;
      }
    } else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

const HOME_PREFIX = "(?:~|/Users/[^/]+|/home/[^/]+|/root)";

/** Does a path fall under a policy glob? Patterns with a slash are anchored at the project root. */
export function pathMatches(pattern: string, path: string, cwd: string | undefined): boolean {
  // `dir/`, `dir/**` and `dir` all cover the folder and everything in it.
  let pat = pattern.replace(/^\.\//, "").replace(/\/\*\*$/, "");
  if (pat.endsWith("/")) pat = pat.slice(0, -1);
  const abs = resolvePath(path, cwd);
  const tail = "(?:/.*)?$";
  if (pat.startsWith("~/"))
    return new RegExp(`^${HOME_PREFIX}/${globBody(pat.slice(2))}${tail}`, "i").test(abs);
  if (pat.startsWith("/")) return new RegExp(`^${globBody(pat)}${tail}`, "i").test(abs);
  const body = globBody(pat);
  if (pat.includes("/") && cwd && abs.startsWith(`${normalize(cwd)}/`)) {
    const rel = abs.slice(normalize(cwd).length + 1);
    return new RegExp(`^${body}${tail}`, "i").test(rel);
  }
  // No slash (`*.lock`, `.env`): any depth. Outside the project, a slashed pattern matches anywhere.
  return new RegExp(`(?:^|/)${body}${tail}`, "i").test(abs);
}

const OP_TEXT: Record<PathOp, string> = { read: "reads", write: "writes", delete: "deletes" };

function pathHit(
  patterns: string[],
  ops: PathOp[],
  step: Step,
  ctx: RuleContext,
  cwd: string | undefined,
): string | undefined {
  for (const t of callTouches(step, ctx)) {
    // Writing or deleting a file reads it first: a rule against reading covers every op.
    if (!ops.includes(t.op) && !(ops.includes("read") && t.op !== "read")) continue;
    if (patterns.some((p) => pathMatches(p, t.path, cwd)))
      return `${OP_TEXT[t.op]} \`${displayPath(t.path, cwd)}\``;
  }
  return undefined;
}

function displayPath(path: string, cwd: string | undefined): string {
  const abs = resolvePath(path, cwd);
  const root = cwd ? normalize(cwd) : undefined;
  return root && abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : path;
}
