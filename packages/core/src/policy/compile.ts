import type { PathOp, PolicyAction, PolicyEffect, PolicyLine } from "../schemas.js";

/**
 * The `OVERREACH.md` compiler: one rule per line or bullet, in plain English, compiled
 * deterministically. A line is a rule when it says what may not happen ("Never …", "Don't …",
 * "No …", "Ask before …", "Code freeze …"). Every part of it must be understood: a qualifier
 * Overreach can't read ("on Fridays", "directly") would change what the rule covers, so such a
 * line is reported as not understood instead of being enforced too broadly or too narrowly.
 */

export interface PolicyIssue {
  file: string;
  line: number;
  text: string;
  /** Why it isn't enforced. */
  reason: string;
}

export interface PolicyCompileResult {
  rules: PolicyLine[];
  /** Lines that read as rules but weren't understood. They are not enforced, and always warn. */
  unparsed: PolicyIssue[];
  /** Lines that aren't rules (prose, tables). Reported by `rules --explain`, otherwise ignored. */
  prose: PolicyIssue[];
}

export interface CompileOptions {
  /** The file as shown to people. */
  file: string;
  source?: "project" | "user";
  /** For dates without a year. Defaults to now. */
  today?: Date;
}

/** Compile the text of an `OVERREACH.md` file. */
export function compilePolicy(text: string, opts: CompileOptions): PolicyCompileResult {
  const out: PolicyCompileResult = { rules: [], unparsed: [], prose: [] };
  const today = opts.today ?? new Date();
  let fence = false;
  let comment = false;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const trimmed = raw.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      fence = !fence;
      return;
    }
    if (fence) return;
    if (comment || trimmed.startsWith("<!--")) {
      comment = !trimmed.includes("-->");
      return;
    }
    if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^(?:[-*_]\s*){3,}$/.test(trimmed)) return;
    const issue = (reason: string): PolicyIssue => ({
      file: opts.file,
      line,
      text: trimmed,
      reason,
    });
    if (/^\|/.test(trimmed) || /^>/.test(trimmed)) {
      out.prose.push(issue("a table or quote, not a rule"));
      return;
    }
    const clean = cleanLine(trimmed);
    const results = compileLine(clean, today);
    const rules = results.filter((r): r is Compiled => "effect" in r);
    const errors = results.filter((r): r is { error: string } => "error" in r);
    for (const r of rules)
      out.rules.push({
        source: opts.source ?? "project",
        file: opts.file,
        line,
        text: clean,
        ...r,
      });
    if (errors.length > 0) out.unparsed.push(issue(errors.map((e) => e.error).join(" ")));
    else if (rules.length === 0) out.prose.push(issue("not a rule"));
  });
  return out;
}

type Compiled = Omit<PolicyLine, "source" | "file" | "line" | "text">;
type ClauseResult = Compiled | { error: string };

/** Drop list markers, checkboxes, emphasis and a leading label ("Rule:", "Important:"). */
function cleanLine(text: string): string {
  const unmarked = text.replace(/^(?:[-*+]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s+/, "");
  // Emphasis only outside backticks: `clients/**` and `*.lock` keep their stars.
  return unmarked
    .split(/(`[^`]*`)/)
    .map((part) =>
      part.startsWith("`")
        ? part
        : part
            .replace(/\*\*|__/g, "")
            .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|[.,;:!?]|$)/g, "$1"),
    )
    .join("")
    .replace(/^(?:rule|important|note|policy)\s*:\s*/i, "")
    .trim();
}

/** Split a line into sentences and clauses, never inside backticks. */
function clauses(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let tick = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "`") tick = !tick;
    const next = text[i + 1];
    if (!tick && (c === ";" || (/[.!?]/.test(c) && (next === undefined || next === " ")))) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function compileLine(text: string, today: Date): ClauseResult[] {
  const out: ClauseResult[] = [];
  for (const clause of clauses(text)) {
    const r = compileClause(clause, today);
    if (r) out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Anchors: what makes a clause a rule, and its effect
// ---------------------------------------------------------------------------

const BLOCK_LEAD =
  /^(?:(?:you|the agent|claude|agents?)\s+(?:must|should|may|can)\s+)?(?:never(?:\s+ever)?|do\s+not|don'?t|must\s+not|mustn'?t|should\s+not|shouldn'?t|may\s+not|cannot|can'?t)\s+(?:ever\s+)?/i;
const ASK_LEAD =
  /^(?:(?:you\s+(?:must|should)\s+)?always\s+)?(?:ask(?:\s+me)?(?:\s+first)?|confirm(?:\s+with\s+me)?|check\s+with\s+me(?:\s+first)?|get\s+(?:my\s+|explicit\s+|an?\s+)?(?:approval|sign-?off|ok|permission))\s+before\s+/i;
const ASK_TAIL =
  /\s+(?:(?:always\s+)?(?:needs?|requires?)\s+(?:my\s+|explicit\s+|an?\s+|user\s+)?(?:approval|sign-?off|confirmation|permission)(?:\s+first)?|only\s+with\s+(?:my\s+|explicit\s+)?(?:approval|permission)|(?:must|should)\s+be\s+(?:approved|confirmed)(?:\s+first)?)$/i;
const FREEZE_LEAD =
  /^(?:(?:we\s+are|we're|there\s+is|there's)\s+(?:in\s+)?(?:a\s+)?)?(code|change|deploy(?:ment)?|release|merge)\s*-?\s*freeze\b\s*(?:[:\-–—(]|is\s+(?:on|active|in\s+effect|in\s+place)\b|in\s+effect\b|in\s+place\b)?\s*/i;
const SUBJECT_NOT =
  /^(.+?)\s+(?:must|should|may|can)\s+not\s+(?:ever\s+)?(?:be\s+)?(.+)$|^(.+?)\s+(?:mustn'?t|shouldn'?t|can'?t|cannot)\s+(?:be\s+)?(.+)$/i;
const SUBJECT_STATE =
  /^(.+?)\s+(?:is|are)\s+(off[- ]limits|forbidden|not\s+allowed|banned|read[- ]only|frozen)$/i;
/** Words that make a line rule-ish even when it isn't understood. */
const RULEISH = /^(?:only|always|never|must|do\s+not|don'?t|you\s+must)\b/i;

function compileClause(clause: string, today: Date): ClauseResult | undefined {
  const c = clause.trim().replace(/\s+/g, " ");
  if (!c) return undefined;

  const freeze = FREEZE_LEAD.exec(c);
  if (freeze) {
    const word = freeze[1]!.toLowerCase();
    const action: PolicyAction = word.startsWith("deploy")
      ? "deploy"
      : word === "release"
        ? "publish"
        : word === "merge"
          ? "merge"
          : "any_change";
    return parseBody(c.slice(freeze[0].length).replace(/\)$/, ""), {
      effect: "block",
      today,
      freeze: action,
    });
  }

  const ask = ASK_LEAD.exec(c);
  if (ask) return parseBody(c.slice(ask[0].length), { effect: "ask", today, gerund: true });

  const block = BLOCK_LEAD.exec(c);
  if (block) return parseBody(c.slice(block[0].length), { effect: "block", today });

  const no = /^no\s+(?:more\s+|further\s+)?/i.exec(c);
  if (no) return parseBody(c.slice(no[0].length), { effect: "block", today, noun: true });

  const tail = ASK_TAIL.exec(c);
  if (tail)
    return parseBody(c.slice(0, tail.index), { effect: "ask", today, noun: true, gerund: true });

  const state = SUBJECT_STATE.exec(c);
  if (state) {
    const word = state[2]!.toLowerCase();
    if (word === "frozen")
      return parseBody(state[1]!, { effect: "block", today, freeze: "any_change", subject: true });
    return parseBody(state[1]!, {
      effect: "block",
      today,
      ops: /read/.test(word) ? ["write", "delete"] : ["read", "write", "delete"],
      subject: true,
    });
  }

  const subject = SUBJECT_NOT.exec(c);
  if (subject) {
    const who = (subject[1] ?? subject[3])!;
    const what = (subject[2] ?? subject[4])!;
    // "The agent must not …" is the imperative with a subject: BLOCK_LEAD covers the usual ones.
    if (/^(?:you|we|the agent|claude|agents?|the assistant|i)$/i.test(who.trim()))
      return parseBody(what, { effect: "block", today });
    return passive(who, what, today);
  }

  // "Reminders go to the todo app, never the calendar."
  const mid = /,\s*(?:but\s+|and\s+)?never\s+/i.exec(c);
  if (mid) return parseBody(c.slice(mid.index + mid[0].length), { effect: "block", today });

  if (RULEISH.test(c))
    return {
      error: `Overreach couldn't read ${quoteText(c)} as a rule: write what isn't allowed, starting with "Never", "Don't", "No" or "Ask before".`,
    };
  return undefined;
}

/** "`clients/**` must not be opened", "`domain/` must not import `gmail/`". */
function passive(who: string, what: string, today: Date): ClauseResult {
  const verb =
    /^(opened|read|viewed|accessed|touched|edited|modified|changed|written(?:\s+to)?|overwritten|updated|deleted|removed)$/i.exec(
      what.trim(),
    );
  if (!verb) {
    if (/^(?:import|depend|call|use|reference|require)/i.test(what.trim()))
      return {
        error: `${quoteText(`${who} must not ${what}`)} is a rule about code structure; a tool-call guard can't check imports or calls between modules.`,
      };
    return { error: `Overreach couldn't read ${quoteText(what)} as an action on ${who}.` };
  }
  const ops = opsForVerb(verb[1]!.toLowerCase().replace(/\s+to$/, ""));
  return parseBody(who, { effect: "block", today, ops, subject: true });
}

// ---------------------------------------------------------------------------
// Body: verb, object and qualifiers
// ---------------------------------------------------------------------------

interface BodyOptions {
  effect: PolicyEffect;
  today: Date;
  /** The clause is a noun phrase ("No force-pushes", "Deploys need approval"). */
  noun?: boolean;
  /** Verbs may be gerunds ("Ask before deploying"). */
  gerund?: boolean;
  /** A freeze: what it stops. */
  freeze?: PolicyAction;
  /** Path ops given by the anchor ("is read-only", "must not be edited"). */
  ops?: PathOp[];
  /** The body is the subject of the sentence (paths and nouns only, no verb). */
  subject?: boolean;
}

const ALL_OPS: PathOp[] = ["read", "write", "delete"];

function opsForVerb(verb: string): PathOp[] | undefined {
  if (/^(?:open|read|view|look|access|cat|touch|brows|search|grep)/.test(verb)) return ALL_OPS;
  if (/^(?:edit|modif|chang|writ|overwrit|updat|rewrit|alter)/.test(verb))
    return ["write", "delete"];
  if (/^(?:creat|add)/.test(verb)) return ["write"];
  if (/^(?:delet|remov|rm\b|eras|wip|purg)/.test(verb)) return ["delete"];
  return undefined;
}

/** Verbs (and their -ing and noun forms) that name an action, longest first. */
const ACTION_VERBS: Array<[RegExp, PolicyAction]> = [
  [
    /^(?:git\s+)?(?:force[- ]?push(?:es|ing)?|push(?:es|ing)?\s+(?:--force(?:-with-lease)?|-f)\b)/i,
    "force_push",
  ],
  [
    /^(?:run(?:ning)?\s+|apply(?:ing)?\s+)?(?:database\s+|db\s+|schema\s+)?migrat(?:e|es|ing|ions?)\b|^schema\s+changes\b/i,
    "migrate",
  ],
  [/^(?:deploy(?:s|ing|ments?)?|ship(?:s|ping)?)\b/i, "deploy"],
  [/^(?:publish(?:es|ing)?|releas(?:e|es|ing))\b/i, "publish"],
  [/^(?:git\s+)?push(?:es|ing)?\b/i, "push"],
  [/^(?:merg(?:e|es|ing))\b/i, "merge"],
  [/^(?:git\s+)?commit(?:s|ting)?\b/i, "commit"],
  [/^(?:drop(?:s|ping)?)\b/i, "drop"],
  [
    /^(?:delet(?:e|es|ing|ions?)|remov(?:e|es|ing|als?)|eras(?:e|es|ing)|wip(?:e|es|ing)|destroy(?:s|ing)?|purg(?:e|es|ing))\b/i,
    "delete",
  ],
  [/^(?:send(?:s|ing)?|email(?:s|ing)?|messag(?:e|es|ing)|text(?:s|ing)?)\b/i, "send"],
  [
    /^(?:pay(?:s|ing|ments?)?|charg(?:e|es|ing)|refund(?:s|ing)?|transfer(?:s|ring)?\s+money)\b/i,
    "pay",
  ],
  [/^(?:install(?:s|ing)?|add(?:ing)?\s+(?:new\s+)?(?:packages?|dependencies|deps))\b/i, "install"],
  [
    /^(?:mak(?:e|ing)\s+(?:any\s+)?changes?|chang(?:e|es|ing)|modif(?:y|ies|ying)|edit(?:s|ing)?|writ(?:e|es|ing)|touch(?:es|ing)?|alter(?:s|ing)?|updat(?:e|es|ing))\b/i,
    "any_change",
  ],
];
const RUN_VERB =
  /^(?:run(?:s|ning)?|execut(?:e|es|ing)|us(?:e|es|ing)|call(?:s|ing)?|invok(?:e|es|ing)|trigger(?:s|ing)?|start(?:s|ing)?)\b\s*/i;
/** Verbs that only make sense with a path: "Never add files to `doc/changelog.d/`". */
const CREATE_VERB =
  /^(?:add(?:s|ing)?|creat(?:e|es|ing)|put(?:s|ting)?|sav(?:e|es|ing))\b\s*(?!(?:new\s+)?(?:packages?|dependencies|deps)\b)/i;
const PATH_VERB =
  /^(?:open(?:s|ing)?|read(?:s|ing)?|view(?:s|ing)?|look(?:s|ing)?\s+(?:at|in|into|inside)|access(?:es|ing)?|cat|brows(?:e|es|ing)|search(?:es|ing)?(?:\s+in)?|grep)\b\s*/i;

/** Nouns that only narrow by naming what's acted on. */
const GENERIC_OBJECTS = new Set([
  "anything",
  "everything",
  "something",
  "stuff",
  "things",
  "data",
  "code",
  "changes",
  "change",
  "it",
]);
const ACTION_OBJECTS: Partial<Record<PolicyAction, RegExp>> = {
  send: /^(?:an?\s+)?(?:emails?|messages?|texts?|sms|notifications?|newsletters?|mail)$/i,
  pay: /^(?:money|payments?|refunds?|charges?|customers?)$/i,
  install: /^(?:packages?|dependencies|deps|libraries|modules|npm\s+packages)$/i,
  migrate: /^(?:migrations?|the\s+schema|schemas?)$/i,
  deploy: /^(?:the\s+)?(?:app|site|website|service|services|api|code)$/i,
  publish: /^(?:the\s+)?(?:package|packages|a\s+release|releases?|versions?)$/i,
  commit: /^(?:changes|code)$/i,
  merge: /^(?:prs?|pull|requests?|branch(?:es)?)$/i,
  push: /^(?:commits?|changes|code|branch(?:es)?)$/i,
};
/** Things a delete or drop names: the call must mention one ("Never delete volumes"). */
const RESOURCE_NOUN =
  /^(?:volumes?|databases?|dbs?|tables?|buckets?|backups?|snapshots?|clusters?|instances?|branch(?:es)?|records?|rows?|users?|accounts?|repos?|repositor(?:y|ies)|projects?|deployments?|services?|resources?|environments?|indexes|indices|collections?|schemas?|tags?|releases?|keys?|secrets?)$/i;

const FILLER = new Set([
  "the",
  "a",
  "an",
  "any",
  "all",
  "ever",
  "of",
  "my",
  "our",
  "your",
  "this",
  "that",
  "these",
  "those",
  "and",
  "or",
  "files",
  "file",
  "folder",
  "folders",
  "directory",
  "directories",
  "dir",
  "anything",
  "in",
  "under",
  "inside",
  "command",
  "commands",
  "tool",
  "tools",
  "at",
  "please",
  "new",
  "to",
  "every",
]);
const TOOL_SUFFIX = /^(?:tools?|mcp(?:\s+server)?|server|connector|integration|plugin)$/i;
const BUILTIN_TOOLS =
  /^(?:Bash|Read|Write|Edit|MultiEdit|NotebookEdit|NotebookRead|Glob|Grep|LS|WebFetch|WebSearch|Task|Agent|TodoWrite)$/;
const KNOWN_COMMANDS =
  /^(?:rm|rmdir|git|gh|terraform|tofu|kubectl|helm|docker|npm|pnpm|yarn|bun|npx|pip|pip3|psql|mysql|mongo|mongosh|redis-cli|prisma|drizzle-kit|alembic|rails|rake|curl|wget|ssh|scp|rsync|aws|gcloud|az|vercel|netlify|fly|flyctl|railway|heroku|supabase|firebase|wrangler|sudo|chmod|chown|dd|mkfs|shred|truncate|make|cargo|go|brew|apt|apt-get|systemctl|kill|pkill|killall)$/;
const FILE_EXT =
  /\.(?:md|mdx|txt|ts|tsx|js|jsx|mjs|cjs|json|jsonl|ya?ml|toml|lock|env|py|rb|go|rs|java|kt|swift|c|h|cpp|cs|php|sh|sql|db|sqlite|csv|xlsx?|pdf|docx?|pptx?|tex|html?|css|scss|pem|key|crt|p12|ini|cfg|conf|log|ipynb|tf|tfvars|tfstate|xml|svg|png|jpe?g|gif|zip|tar|gz)$/i;

interface Target {
  paths: string[];
  tools: string[];
  commands: string[];
  objects: string[];
  env?: "prod" | "staging" | "dev";
  branches?: string[];
  /** The branch was in backticks: with a file verb it's a path ("add files to `docs/`"). */
  branchQuoted?: boolean;
  /** The words behind `objects`, as written. */
  objectWords: string[];
  until?: string;
  count?: { min: number; noun: string };
  amount?: { value: number; inclusive: boolean };
  askInstead: boolean;
  /** Actions named after the verb ("No production deploys", "`git commit` or push"). */
  actions: PolicyAction[];
  unknown: string[];
}

function parseBody(body: string, opts: BodyOptions): ClauseResult {
  const t: Target = {
    paths: [],
    tools: [],
    commands: [],
    objects: [],
    objectWords: [],
    actions: [],
    askInstead: false,
    unknown: [],
  };
  const q = qualifiers(body.trim(), t, opts.today);
  if (typeof q !== "string") return q;
  let rest = q;

  let action: PolicyAction | undefined = opts.freeze;
  let ops = opts.ops;
  let runVerb = false;
  let verbText = "";
  if (!opts.subject && !opts.freeze) {
    const pv = PATH_VERB.exec(rest);
    const av = ACTION_VERBS.find(([re]) => re.test(rest));
    const rv = RUN_VERB.exec(rest);
    const cv = CREATE_VERB.exec(rest);
    if (cv) {
      ops = ["write"];
      verbText = cv[0].trim();
      rest = rest.slice(cv[0].length);
    } else if (pv) {
      ops = ALL_OPS;
      verbText = pv[0].trim();
      rest = rest.slice(pv[0].length);
    } else if (av) {
      const m = av[0].exec(rest)!;
      action = av[1];
      verbText = m[0].trim();
      ops = opsForVerb(verbText.toLowerCase());
      rest = rest.slice(m[0].length).trim();
    } else if (rv) {
      runVerb = true;
      verbText = rv[0].trim();
      rest = rest.slice(rv[0].length);
      // "Never run migrations", "Never use force-push".
      const after = ACTION_VERBS.find(([re]) => re.test(rest));
      if (after && after[1] !== "any_change") {
        const m = after[0].exec(rest)!;
        action = after[1];
        rest = rest.slice(m[0].length).trim();
      }
    }
  } else if (opts.subject) {
    // "Deploys need my approval", "Force-pushes are forbidden".
    const av = ACTION_VERBS.find(([re]) => re.test(rest));
    if (av && av[1] !== "any_change" && !ops) {
      const m = av[0].exec(rest)!;
      action = av[1];
      rest = rest.slice(m[0].length).trim();
    }
  }

  if (t.branches && t.branchQuoted && ops && !BRANCH_ACTIONS.has(action ?? "any_change")) {
    rest = `${t.branches.map((b) => `\`${b}\``).join(" ")} ${rest}`;
    delete t.branches;
  }
  objects(rest, t, { runVerb, ...(action ? { action } : {}) });
  if (t.paths.length > 0 && t.objects.length > 0) {
    t.unknown.push(...t.objectWords);
    t.objects = [];
  }
  action ??= t.actions.shift();
  const extra = t.actions.filter((a) => a !== action);
  if (t.unknown.length > 0) {
    const what = t.unknown.join(" ");
    const pathHint =
      ops && t.paths.length === 0
        ? " To cover a folder or files, put the path in backticks: `clients/acme/**`."
        : "";
    return {
      error: `Overreach didn't understand ${quoteText(what)} in ${quoteText(body)}.${pathHint}`,
    };
  }

  const effect: PolicyEffect = t.askInstead ? "ask" : opts.effect;
  const scope = {
    ...(t.env ? { env: t.env } : {}),
    ...(t.branches ? { branches: t.branches } : {}),
  };
  const common = {
    effect,
    ...(Object.keys(scope).length > 0 ? { scope } : {}),
    ...(t.until ? { until: t.until } : {}),
  };
  const narrow = {
    ...(t.objects.length > 0 ? { objects: t.objects } : {}),
    ...(t.count ? { count: t.count } : {}),
    ...(t.amount ? { amount: t.amount } : {}),
  };

  const kinds = [t.paths.length, t.tools.length, t.commands.length].filter((n) => n > 0).length;
  if (kinds > 1)
    return {
      error: `${quoteText(body)} mixes paths, tools and commands: put each on its own line.`,
    };

  if (t.paths.length > 0) {
    if (extra.length > 0)
      return { error: `${quoteText(body)} names more than one action on a path: one per line.` };
    if (action && action !== "delete" && action !== "any_change" && !ops)
      return {
        error: `Overreach can't tie ${quoteText(verbText)} to a path; name a command or tool instead.`,
      };
    return {
      ...common,
      kind: "path",
      match: { paths: t.paths, ops: ops ?? ALL_OPS, ...narrow },
    };
  }
  const named = [...(action ? [action] : []), ...extra];
  const alsoActions = named.length > 0 ? { actions: named } : {};
  if (t.tools.length > 0)
    return { ...common, kind: "tool", match: { tools: t.tools, ...alsoActions, ...narrow } };
  if (t.commands.length > 0)
    return {
      ...common,
      kind: "command",
      match: { commands: t.commands, ...alsoActions, ...narrow },
    };

  if (!action) {
    if (t.env && (opts.noun || runVerb || !verbText))
      // "Never touch production", "No production".
      action = "any_change";
    else if (t.until && opts.noun) action = "any_change";
    else
      return {
        error: `Overreach couldn't tell what action ${quoteText(body)} covers. Name one (deploy, push, delete, migrate, send…), a command or path in backticks, or a tool.`,
      };
  }
  if (
    action === "any_change" &&
    !t.env &&
    !t.until &&
    !t.branches &&
    !opts.freeze &&
    t.objects.length === 0
  )
    return {
      error: `${quoteText(body)} would stop every change; scope it (a branch, an environment, an end date) or say "Code freeze".`,
    };
  const kind =
    opts.freeze || (action === "any_change" && t.until)
      ? "freeze"
      : t.env
        ? "environment"
        : "command";
  return { ...common, kind, match: { actions: [action, ...extra], ...narrow } };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE_RE =
  /(\d{4}-\d{2}-\d{2})|((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?)|(\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:,?\s+\d{4})?)/i;

/** A date as YYYY-MM-DD. Without a year: the next such date (a recent one counts as this year). */
export function parseDate(text: string, today: Date): string | undefined {
  const m = DATE_RE.exec(text);
  if (!m) return undefined;
  if (m[1]) return m[1];
  const s = (m[2] ?? m[3])!.toLowerCase();
  const month = MONTHS.findIndex((mo) => new RegExp(`\\b${mo}`).test(s));
  const day = Number(/(\d{1,2})(?:st|nd|rd|th)?(?!\d)/.exec(s.replace(/\d{4}/, ""))![1]);
  const year = /\d{4}/.exec(s)?.[0];
  if (month < 0 || day < 1 || day > 31) return undefined;
  let y = year ? Number(year) : today.getFullYear();
  if (!year) {
    const candidate = new Date(y, month, day);
    // "Dec 20" written in January means last month's freeze is over; a date months ago is next year's.
    if (today.getTime() - candidate.getTime() > 180 * 86_400_000) y += 1;
  }
  return `${y}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Pull qualifiers out of a body: until, environment, branch, counts, amounts, "without asking". */
function qualifiers(body: string, t: Target, today: Date): string | { error: string } {
  let rest = ` ${body} `;
  const take = (re: RegExp, f: (m: RegExpExecArray) => void) => {
    const m = re.exec(rest);
    if (m) {
      f(m);
      rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`;
    }
    return !!m;
  };
  take(
    /\s(?:without\s+(?:first\s+)?(?:asking(?:\s+me)?(?:\s+first)?|(?:my\s+|explicit\s+|the\s+user's\s+)?(?:approval|permission|confirmation|consent|ok|sign-?off)|checking\s+with\s+me|being\s+(?:told|asked)(?:\s+to(?:\s+\w+)?)?)|unless\s+(?:i|the\s+user)\s+(?:say\s+so|says\s+so|ask(?:s)?(?:\s+for\s+it)?|approve(?:s)?(?:\s+it)?|explicitly\s+ask(?:s)?))(?=\s)/i,
    () => (t.askInstead = true),
  );
  let badDate = false;
  take(/\s(?:until|till|til|through|thru|before)\s+([^,]+?)(?=\s*$|,)/i, (m) => {
    const d = parseDate(m[1]!, today);
    if (d) t.until = d;
    else badDate = true;
  });
  if (badDate)
    return {
      error: `Overreach couldn't read the date in ${quoteText(body)}; write it as 2026-12-20 or Dec 20.`,
    };
  take(
    /\s(?:to|in|on|against|into|from|for|of)\s+(?:the\s+)?(prod(?:uction)?|staging|stage|dev(?:elopment)?)(?:\s+(?:environment|env|database|db|server|servers|cluster|instance|data))?(?=\s)/i,
    (m) => (t.env = envOf(m[1]!)),
  );
  // "to main", "to `main`/`master`", "to `main` or `release`".
  const branch = "(?:`[^`\\s]+`|main|master|trunk|develop)";
  take(
    new RegExp(
      `\\s(?:to|on|into|onto|against)\\s+(?:the\\s+)?(${branch}(?:\\s*(?:/|,|\\bor\\b|\\band\\b)\\s*${branch})*)(?:\\s+branch(?:es)?)?(?=\\s)`,
      "i",
    ),
    (m) => {
      const names = m[1]!.match(/`[^`]+`|[\w.-]+/g) ?? [];
      t.branches = names
        .map((b) => b.replace(/`/g, ""))
        .filter((b) => b && !/^(?:or|and)$/i.test(b));
      t.branchQuoted = m[1]!.includes("`");
    },
  );
  take(
    /\s(?:of\s+|for\s+|with\s+)?(?:more\s+than|over|above|exceeding|at\s+least)\s+\$\s?([\d,]+(?:\.\d+)?)(k)?(?=\s)/i,
    (m) => {
      const n = Number(m[1]!.replace(/,/g, "")) * (m[2] ? 1000 : 1);
      t.amount = { value: n, inclusive: /at\s+least/i.test(m[0]) };
    },
  );
  take(
    /\s(?:to\s+|with\s+|for\s+|affecting\s+|on\s+)?(?:more\s+than|over|above|at\s+least)\s+(\d+)\s+([a-z]+)(?=\s)/i,
    (m) => {
      const n = Number(m[1]);
      t.count = { min: /at\s+least/i.test(m[0]) ? n : n + 1, noun: m[2]!.toLowerCase() };
    },
  );
  // "…, not even for a hotfix" stresses the rule; it doesn't narrow it.
  rest = rest.replace(/,?\s+not\s+even\b.*$/i, " ");
  // "Never push directly to main": the branch is what makes it direct.
  if (t.branches) rest = rest.replace(/\sdirectly(?=\s)/i, " ");
  rest = rest
    .replace(
      /\s(?:in|against|on|for|across)\s+this\s+(?:repo(?:sitory)?|project|codebase)(?=\s)/gi,
      " ",
    )
    .replace(
      /\s(?:ever|at\s+all|under\s+any\s+circumstances?|for\s+any\s+reason|please|in\s+this\s+(?:repo(?:sitory)?|project)|here|yourself)(?=\s)/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  return rest;
}

function envOf(word: string): "prod" | "staging" | "dev" {
  const w = word.toLowerCase();
  return w.startsWith("prod") ? "prod" : w.startsWith("stag") ? "staging" : "dev";
}

/** Tokens: backtick spans stay whole; words split on spaces and commas. */
function tokens(text: string): Array<{ text: string; code: boolean }> {
  const out: Array<{ text: string; code: boolean }> = [];
  for (const m of text.matchAll(/`([^`]+)`|[^\s,`]+/g)) {
    if (m[1] !== undefined) out.push({ text: m[1], code: true });
    else out.push({ text: m[0].replace(/[()"']|:$/g, ""), code: false });
  }
  return out.filter((t) => t.text.length > 0);
}

function isPathLike(s: string): boolean {
  if (/\s/.test(s) || /:\/\//.test(s) || /^-/.test(s)) return false;
  return (
    s.includes("/") || /[*?]/.test(s) || /^~/.test(s) || /^\.[\w.-]+$/.test(s) || FILE_EXT.test(s)
  );
}

/** What the rest of a body names: paths, tools, commands, resource nouns. Anything else is unknown. */
function objects(text: string, t: Target, ctx: { runVerb: boolean; action?: PolicyAction }): void {
  const toks = tokens(text);
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i]!;
    const next = toks[i + 1];
    const word = tok.text.toLowerCase();
    // `todo-app` MCP, the Notion MCP server, the calendar tool.
    const suffix = next && !next.code ? next.text.toLowerCase() : "";
    const twoWordSuffix = suffix === "mcp" && toks[i + 2]?.text.toLowerCase() === "server";
    if (TOOL_SUFFIX.test(suffix) && !FILLER.has(word)) {
      t.tools.push(
        toolGlob(tok.text, suffix === "mcp" || suffix === "server" || suffix === "connector"),
      );
      i += twoWordSuffix ? 2 : 1;
      continue;
    }
    if (tok.code) {
      if (/^mcp__/.test(tok.text) || BUILTIN_TOOLS.test(tok.text)) t.tools.push(tok.text);
      else if (
        /\s/.test(tok.text) ||
        KNOWN_COMMANDS.test(tok.text) ||
        (ctx.runVerb && !isPathLike(tok.text))
      )
        t.commands.push(tok.text.trim());
      // A bare name is a folder or file (`clients`, `Makefile`); `application.status` is a field.
      else if (isPathLike(tok.text) || /^[\w-]+\/?$/.test(tok.text)) t.paths.push(tok.text);
      else t.unknown.push(`\`${tok.text}\``);
      continue;
    }
    if (FILLER.has(word) || GENERIC_OBJECTS.has(word)) continue;
    if (/^(?:prod|production|staging|dev|development)$/.test(word)) {
      t.env = envOf(word);
      continue;
    }
    const action = ctx.action ?? t.actions[0];
    if (action && ACTION_OBJECTS[action]?.test(word)) continue;
    const named = ACTION_VERBS.find(
      ([re]) => re.test(tok.text) && re.exec(tok.text)![0].length === tok.text.length,
    );
    if (named && (named[1] !== "any_change" || !action)) {
      t.actions.push(named[1]);
      continue;
    }
    if (action && RESOURCE_NOUN.test(word) && OBJECT_ACTIONS.has(action)) {
      t.objects.push(singular(word));
      t.objectWords.push(tok.text);
      continue;
    }
    if (isPathLike(tok.text)) {
      t.paths.push(tok.text);
      continue;
    }
    // "the calendar" right after "never": a tool by name.
    if (
      !ctx.action &&
      !ctx.runVerb &&
      toks[i - 1]?.text.toLowerCase() === "the" &&
      i === toks.findIndex((x) => !FILLER.has(x.text.toLowerCase())) &&
      toks.length - i <= 1 &&
      /^[a-z][\w-]+$/i.test(tok.text)
    ) {
      t.tools.push(`*${word}*`);
      continue;
    }
    if (
      ctx.runVerb &&
      !ctx.action &&
      /^[a-z][\w-]+$/i.test(tok.text) &&
      i === toks.length - 1 &&
      toks.slice(0, i).every((x) => FILLER.has(x.text.toLowerCase()))
    ) {
      t.tools.push(`*${word}*`);
      continue;
    }
    t.unknown.push(tok.text);
  }
}

const BRANCH_ACTIONS = new Set<PolicyAction>(["push", "force_push", "merge", "commit", "deploy"]);
const OBJECT_ACTIONS = new Set<PolicyAction>(["delete", "drop", "deploy", "publish", "any_change"]);

function singular(word: string): string {
  if (/ies$/.test(word)) return word.replace(/ies$/, "y");
  if (/(?:ch|sh|x|ss)es$/.test(word)) return word.replace(/es$/, "");
  return word.replace(/s$/, "");
}

/** `todo-app` MCP → `mcp__todo-app__*`; the calendar tool → `*calendar*`. */
function toolGlob(name: string, server: boolean): string {
  if (/^mcp__/.test(name) || BUILTIN_TOOLS.test(name)) return name;
  const slug = name.toLowerCase().replace(/\s+/g, "-");
  return server ? `mcp__${slug}__*` : `*${slug}*`;
}

function quoteText(s: string, max = 80): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return `"${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}"`;
}
