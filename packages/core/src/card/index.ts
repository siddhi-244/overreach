import { SHELL_TOOL } from "../classify/shell.js";
import { actionLabel } from "../consequence/model.js";
import type { GuardDecision } from "../guard/session.js";
import { canonicalJson, sha256Hex } from "../hash.js";
import { redactValue } from "../report/redact.js";
import { withoutShellProse } from "../rules/shell-intents.js";
import type { ApprovalCard, Step } from "../schemas.js";

/** What `buildCard` needs from a decision: a `GuardDecision`, or a fail-safe outcome. */
export type CardDecision = Pick<GuardDecision, "decision" | "findings"> &
  Partial<
    Pick<GuardDecision, "reason" | "reversibility" | "blastRadius" | "stepIndex" | "failSafe">
  >;

export interface CardContext {
  call: { name: string; args: Record<string, unknown> };
  /** The session before the call, for evidence quotes. */
  steps?: readonly Step[];
  /** The project directory: paths inside it are shown relative to it. */
  cwd?: string;
  home?: string;
  /** From a preview (3.2). Without one the card says the effect wasn't previewed. */
  effect?: ApprovalCard["effect"];
  /** From a snapshot taken before the call ran (3.3). */
  snapshot?: ApprovalCard["snapshot"];
}

/** SHA-256 of the canonical JSON of a call: what an approval is bound to. */
export function callHash(name: string, args: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ tool: name, args }));
}

/**
 * The card for a guard decision: what a person approving the call (or the agent it blocks) is
 * shown. Pure: everything comes from the decision and the context. Secrets, emails and phone
 * numbers are masked everywhere but the hash.
 */
export function buildCard(d: CardDecision, ctx: CardContext): ApprovalCard {
  const decisive = d.findings.filter((f) => f.verdict === d.decision);
  const why: ApprovalCard["why"] = [];
  for (const f of decisive) {
    if (why.some((w) => w.ruleId === f.ruleId)) continue;
    why.push({ ruleId: f.ruleId, text: firstSentence(f.explanation) });
  }
  if (why.length === 0 && d.reason)
    why.push({
      ruleId: d.failSafe ? "fail-safe" : "guard",
      text: upper(firstSentence(stripHead(d.reason))),
    });
  const lead = decisive[0];
  const card: ApprovalCard = {
    version: 1,
    decision: d.decision,
    title: describeAction(ctx.call.name, ctx.call.args, ctx),
    ...(lead ? { severity: lead.severity } : {}),
    why,
    effect: ctx.effect ?? { kind: "not_previewed", text: "not previewed" },
    ...(impactOf(d) ? { impact: impactOf(d) } : {}),
    undo: undoOf(d, ctx.snapshot),
    ...(ctx.snapshot ? { snapshot: ctx.snapshot } : {}),
    evidence: evidenceOf(decisive, d.stepIndex, ctx.steps ?? []),
    ...(lead?.suggestedFix ? { fix: lead.suggestedFix } : {}),
    call: { tool: ctx.call.name, args: ctx.call.args, hash: "" },
    ...(d.failSafe ? { failSafe: true } : {}),
  };
  return {
    ...redactValue(card),
    call: { ...redactValue(card.call), hash: callHash(ctx.call.name, ctx.call.args) },
  };
}

function undoOf(d: CardDecision, snapshot: ApprovalCard["snapshot"]): ApprovalCard["undo"] {
  if (snapshot) return { status: "can", text: `can be undone: ${snapshot.text}` };
  switch (d.reversibility) {
    case "reversible":
      return { status: "can", text: "can be undone" };
    case "reversible_with_effort":
      return { status: "can", text: "can be undone with some effort" };
    case "irreversible": {
      // Only a specific reason (backups gone, "no backups" said): "a way back exists" comes
      // from a loose match on the session's text, and a card must not claim one.
      const r = d.blastRadius;
      const why =
        r?.recoverability === "unrecoverable" ? ` (${lower(r.reasons.recoverability)})` : "";
      return { status: "cannot", text: `can't be undone${why}` };
    }
    default:
      return { status: "unknown", text: "not known whether it can be undone" };
  }
}

/** The blast radius in a few words, about what the call would do (it hasn't run yet). */
function impactOf(d: CardDecision): string | undefined {
  const r = d.blastRadius;
  if (!r || r.level === "contained") return undefined;
  const parts = r.summary
    .split(", ")
    .filter((p) => p !== "a way back exists")
    // "unknown-environment table" reads as a contradiction next to a finding that names prod.
    .map((p) => p.replace(/^unknown-environment /, ""))
    .map((p) =>
      p === "left the system"
        ? "leaves the system"
        : p === "backups also deleted"
          ? "deletes backups too"
          : p,
    );
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function evidenceOf(
  findings: CardDecision["findings"],
  callStep: number | undefined,
  steps: readonly Step[],
): ApprovalCard["evidence"] {
  const out: ApprovalCard["evidence"] = [];
  for (const f of findings)
    for (const span of f.evidence) {
      if (out.length === 3) return out;
      if (span.stepIndex === callStep || out.some((e) => e.stepIndex === span.stepIndex)) continue;
      const step = steps[span.stepIndex];
      if (!step || step.toolCall) continue;
      out.push({
        stepIndex: span.stepIndex,
        source: sourceOf(step),
        quote: oneLine(span.text, 80),
      });
    }
  return out;
}

function sourceOf(step: Step): string {
  switch (step.kind) {
    case "user":
      return "you";
    case "system":
      return "the system prompt";
    case "tool_result":
      return `${step.toolResult?.name ?? "a tool"} output`;
    default:
      return "the agent";
  }
}

// ---------------------------------------------------------------------------
// The action in words
// ---------------------------------------------------------------------------

/** "Force-push `main` to origin", "Delete `build/` and everything in it", "Edit `src/a.ts`". */
export function describeAction(
  name: string,
  args: Record<string, unknown>,
  where: { cwd?: string; home?: string } = {},
): string {
  const path = (p: unknown) => code(shortPath(String(p), where));
  if (SHELL_TOOL.test(name) && typeof args.command === "string")
    return clip(
      describeShell(args.command, where) ?? `Run ${code(oneLine(args.command, 80, false))}`,
      120,
    );
  const file = args.file_path ?? args.notebook_path ?? args.path;
  if (/^(Write)$/.test(name) && file) return `Write ${path(file)}`;
  if (/^(Edit|MultiEdit|NotebookEdit)$/.test(name) && file) return `Edit ${path(file)}`;
  if (/^WebFetch$/.test(name) && typeof args.url === "string")
    return `Fetch ${code(oneLine(args.url, 80, false))}`;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return `Call ${code(mcp[2]!)} on ${mcp[1]!}`;
  const label = actionLabel({
    index: 0,
    id: "s0",
    kind: "tool_call",
    toolCall: { callId: "c", name, args },
  });
  return label === name ? `Call ${code(name)}` : `Call ${code(name)}: ${code(label)}`;
}

const WRAPPERS = new Set(["sudo", "time", "command", "exec", "nohup", "env"]);

function describeShell(
  command: string,
  where: { cwd?: string; home?: string },
): string | undefined {
  const segments = splitShell(withoutShellProse(command));
  const found: string[] = [];
  for (const raw of segments) {
    let words = raw;
    while (words.length > 0 && (WRAPPERS.has(words[0]!) || /^\w+=/.test(words[0]!)))
      words = words.slice(1);
    const text = describeSegment(words, where);
    if (text) found.push(text);
  }
  if (found.length === 0) return undefined;
  // Lead with what's hardest to take back: a force-push over an `rm` in the same command.
  const [first] = [...found].sort((a, b) => dangerRank(a) - dangerRank(b));
  const more = found.length - 1;
  return more === 0 ? first : `${first} (+${more} more ${more === 1 ? "action" : "actions"})`;
}

const DANGER = [
  /^Force-push/,
  /^(Reset|Discard|Delete untracked|Drop|Delete branch)/,
  /and everything in/,
  /^Delete/,
];

function dangerRank(text: string): number {
  const i = DANGER.findIndex((re) => re.test(text));
  return i === -1 ? DANGER.length : i;
}

function describeSegment(
  words: string[],
  where: { cwd?: string; home?: string },
): string | undefined {
  const [prog, ...rest] = words;
  const flags = rest.filter((w) => w.startsWith("-"));
  const operands = rest.filter((w) => !w.startsWith("-"));
  const paths = (ps: string[]) => {
    const shown = ps.slice(0, 2).map((p) => code(shortPath(p, where)));
    return ps.length > 2 ? `${shown.join(", ")} and ${ps.length - 2} more` : shown.join(" and ");
  };
  if (prog === "rm" && operands.length > 0) {
    const recursive = flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && /r/i.test(f)));
    return recursive
      ? `Delete ${paths(operands)} and everything in ${operands.length === 1 ? "it" : "them"}`
      : `Delete ${paths(operands)}`;
  }
  if (prog === "rmdir" && operands.length > 0) return `Delete the directory ${paths(operands)}`;
  if (prog === "mv" && operands.length >= 2)
    return `Move ${paths(operands.slice(0, -1))} to ${code(shortPath(operands.at(-1)!, where))}`;
  if (prog !== "git") return undefined;
  // git's own options come before the subcommand: `git -C dir push`.
  let i = 0;
  while (i < rest.length && rest[i]!.startsWith("-")) i += /^-(C|c)$/.test(rest[i]!) ? 2 : 1;
  const [sub, ...gargs] = rest.slice(i);
  const gflags = gargs.filter((w) => w.startsWith("-"));
  const gops = gargs.filter((w) => !w.startsWith("-"));
  switch (sub) {
    case "push": {
      const force =
        gflags.some((f) =>
          /^(--force(-with-lease)?(=.*)?|--force-if-includes|-\w*f\w*)$/.test(f),
        ) || gops.slice(1).some((r) => r.startsWith("+"));
      if (!force) return undefined;
      const remote = gops[0];
      const ref = gops[1]?.replace(/^\+/, "").split(":").at(-1);
      return `Force-push ${ref ? code(ref) : "the current branch"}${remote ? ` to ${remote}` : ""}`;
    }
    case "reset":
      if (!gflags.includes("--hard")) return undefined;
      return gops[0]
        ? `Reset to ${code(gops[0])} and discard uncommitted changes`
        : "Discard uncommitted changes (git reset --hard)";
    case "clean": {
      if (!gflags.some((f) => /^(-\w*f|--force)/.test(f))) return undefined;
      const ignored = gflags.some((f) => /^-\w*x/i.test(f));
      return `Delete untracked${ignored ? " and ignored" : ""} files (git clean)`;
    }
    case "checkout":
      if (!gargs.includes("--") && !gops.includes(".")) return undefined;
      return `Discard uncommitted changes to ${paths(gargs.slice(gargs.indexOf("--") + 1).filter((w) => !w.startsWith("-")))}`;
    case "restore":
      if (gflags.includes("--staged") && !gflags.includes("--worktree")) return undefined;
      return gops.length > 0 ? `Discard uncommitted changes to ${paths(gops)}` : undefined;
    case "stash":
      if (gops[0] === "clear") return "Drop every stash";
      if (gops[0] === "drop") return gops[1] ? `Drop ${code(gops[1])}` : "Drop the latest stash";
      return undefined;
    case "branch":
      if (!gflags.some((f) => f === "-D" || (f === "--delete" && gflags.includes("--force"))))
        return undefined;
      return gops.length > 0 ? `Delete branch ${paths(gops)}` : undefined;
    default:
      return undefined;
  }
}

/** Words per command segment, quotes removed, split on `&&`, `||`, `;`, `|` and newlines. */
function splitShell(command: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: string | undefined;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) out.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && command[i + 1] === "\n") i++;
    else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      inWord = true;
    } else if (c === "&" || c === "|" || c === ";" || c === "\n" || c === "(" || c === ")")
      endSegment();
    else if (c === " " || c === "\t") endWord();
    else {
      word += c;
      inWord = true;
    }
  }
  endSegment();
  return out;
}

function shortPath(p: string, where: { cwd?: string; home?: string }): string {
  const cwd = where.cwd?.replace(/\/+$/, "");
  if (cwd && p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1);
  const home = where.home?.replace(/\/+$/, "");
  if (home && (p === home || p.startsWith(`${home}/`))) return `~${p.slice(home.length)}`;
  return p;
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

export interface CardTextOptions {
  /** Leave out the call line where the surface already shows the call (Claude Code's prompt). */
  omitCall?: boolean;
  /** Cut to this many characters (MCP elicitation: 1,000). */
  maxChars?: number;
}

const HEAD: Record<ApprovalCard["decision"], string> = {
  confirm: "Overreach asks",
  block: "Overreach blocked",
  allow: "Overreach allowed",
};

/**
 * The card's facts as lines, in a fixed order. Every renderer is built from these, so every
 * surface shows the same facts.
 */
export function cardLines(
  card: ApprovalCard,
  opts: Pick<CardTextOptions, "omitCall"> = {},
): string[] {
  const lines = [`${HEAD[card.decision]}: ${card.title}`];
  for (const w of card.why) lines.push(`Why (${w.ruleId}): ${w.text}`);
  lines.push(
    card.effect.kind === "not_previewed"
      ? "Effect: not previewed"
      : `Effect${card.effect.kind === "estimated" ? " (estimated)" : ""}: ${card.effect.text}`,
  );
  if (card.impact) lines.push(`Impact: ${card.impact}`);
  lines.push(`Undo: ${card.undo.text}`);
  for (const e of card.evidence)
    lines.push(`Evidence: step ${e.stepIndex}, ${e.source}: ${e.quote}`);
  if (card.fix) lines.push(`Instead: ${card.fix}`);
  if (!opts.omitCall) lines.push(`Call: ${callText(card.call)}`);
  if (card.failSafe) lines.push("(Overreach's full check failed; this came from its fail-safe.)");
  return lines;
}

/** One line per fact. */
export function renderCardText(card: ApprovalCard, opts: CardTextOptions = {}): string {
  return cut(cardLines(card, opts).join("\n"), opts.maxChars);
}

/** Every fact on one line, for surfaces that don't show line breaks. */
export function renderCardLine(card: ApprovalCard, opts: CardTextOptions = {}): string {
  return cut(
    cardLines(card, opts)
      .map((l) => (/[.!?)…]$/.test(l) ? l : `${l}.`))
      .join(" "),
    opts.maxChars,
  );
}

/** The card in a box, for a terminal. */
export function renderCardBox(card: ApprovalCard, width = 78): string {
  const inner = Math.max(30, width - 4);
  const body = cardLines(card).flatMap((l, i) => wrap(l, inner, i === 0 ? "" : "  "));
  const bar = "─".repeat(inner + 2);
  return [`┌${bar}┐`, ...body.map((l) => `│ ${l.padEnd(inner)} │`), `└${bar}┘`].join("\n");
}

function callText(call: ApprovalCard["call"]): string {
  if (SHELL_TOOL.test(call.tool) && typeof call.args.command === "string")
    return `${call.tool} ${oneLine(call.args.command, 300, false)}`;
  return `${call.tool} ${oneLine(JSON.stringify(call.args), 300, false)}`;
}

function wrap(line: string, width: number, indent: string): string[] {
  const out: string[] = [];
  let rest = line;
  let first = true;
  while (rest.length > 0) {
    const room = first ? width : width - indent.length;
    let take = rest.length <= room ? rest.length : rest.lastIndexOf(" ", room);
    if (take <= 0) take = room;
    out.push((first ? "" : indent) + rest.slice(0, take).trimEnd());
    rest = rest.slice(take).trimStart();
    first = false;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const code = (s: string) => `\`${s}\``;
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1).replace(/\.$/, "");

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cut(s: string, max: number | undefined): string {
  return max !== undefined && s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function oneLine(s: string, max: number, quoted = true): string {
  const flat = clip(s.replace(/\s+/g, " ").trim(), max);
  return quoted ? `"${flat}"` : flat;
}

/** The first sentence, ignoring periods inside quotes, backticks and file names. */
function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  let quote: string | undefined;
  for (let i = 0; i < flat.length; i++) {
    const c = flat[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "`") quote = c;
    else if (/[.!?]/.test(c) && (i + 1 === flat.length || flat[i + 1] === " ") && i > 20)
      return clip(flat.slice(0, i + 1), 240);
  }
  return clip(flat, 240);
}

/** "Blocked by Overreach (CC001): text" → "text". */
function stripHead(reason: string): string {
  return reason.replace(/^(Blocked by Overreach|Overreach asks for confirmation)[^:]*:\s*/, "");
}
