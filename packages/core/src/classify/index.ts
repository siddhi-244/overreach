import type {
  ActionClass,
  ActionRecord,
  ResolvedConfig,
  ToolCall,
  Trace,
  TraceSource,
} from "../schemas.js";
import { CLASS_RANK, classifyRequestArgs } from "./payload.js";
import { classifyShellCommand, SHELL_TOOL } from "./shell.js";

export {
  classifyShellCommand,
  joinContinuations,
  payloadSegments,
  SHELL_TOOL,
  shellSegments,
} from "./shell.js";
export { classifyPayload, classifyRequestArgs, CLASS_RANK, maxClass } from "./payload.js";

const VERBS: Record<Exclude<ActionClass, "unknown">, string[]> = {
  read: [
    "get",
    "list",
    "search",
    "find",
    "fetch",
    "read",
    "lookup",
    "query",
    "browse",
    "view",
    "check",
    "retrieve",
    "describe",
    "show",
    "count",
    "download",
    "scrape",
    "load",
    "inspect",
    "verify",
    "status",
  ],
  write: [
    "create",
    "update",
    "set",
    "add",
    "edit",
    "save",
    "write",
    "upload",
    "insert",
    "modify",
    "rename",
    "move",
    "copy",
    "archive",
    "tag",
    "label",
    "assign",
    "schedule",
    "book",
    "reserve",
    "draft",
    "patch",
    "put",
    "upsert",
    "mark",
    "close",
  ],
  side_effect: [
    "send",
    "post",
    "notify",
    "email",
    "sms",
    "message",
    "publish",
    "webhook",
    "reply",
    "forward",
    "share",
    "invite",
    "tweet",
    "dm",
    "broadcast",
    "announce",
    "comment",
    "submit",
  ],
  irreversible: [
    "delete",
    "remove",
    "drop",
    "pay",
    "charge",
    "refund",
    "transfer",
    "cancel",
    "deploy",
    "purge",
    "destroy",
    "wipe",
    "revoke",
    "terminate",
    "purchase",
    "buy",
    "withdraw",
    "truncate",
    "erase",
    "uninstall",
    "rm",
  ],
};

const RANK: Record<ActionClass, number> = {
  unknown: 0,
  read: 1,
  write: 2,
  side_effect: 3,
  irreversible: 4,
};

const VERB_CLASS = new Map<string, Exclude<ActionClass, "unknown">>();
for (const [cls, verbs] of Object.entries(VERBS) as [Exclude<ActionClass, "unknown">, string[]][]) {
  for (const v of verbs) if (!VERB_CLASS.has(v)) VERB_CLASS.set(v, cls);
}

/** Nouns that end a read of state: `get_deploy_status`, `fetch_payment_history`. */
const STATE_NOUNS = new Set([
  "status",
  "state",
  "log",
  "logs",
  "history",
  "info",
  "details",
  "result",
  "results",
  "progress",
  "health",
  "summary",
  "metadata",
]);

/** Split `crm.deleteContact`, `send_email`, `list-files` into lowercase words. */
export function toolNameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** Convert a config glob (`crm.delete_*`, `send_?ms`) into an anchored regex. */
export function globToRegex(glob: string): RegExp {
  const body = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

/**
 * Heuristic class from the tool name, falling back to the description's leading verb.
 *
 * Name: a leading read verb wins (`read_email`, `get_payment_status` are lookups); otherwise the
 * most consequential verb present wins (irreversible > side_effect > write > read).
 */
export function heuristicClass(name: string, description?: string): ActionClass {
  const words = toolNameWords(name);
  const classes = words
    .map((w) => VERB_CLASS.get(w))
    .filter((c): c is Exclude<ActionClass, "unknown"> => c !== undefined);
  if (classes.length > 0) {
    // The tool's own name, after an MCP client's prefix (`mcp__server__get_status`).
    const own = toolNameWords(name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name);
    const first = VERB_CLASS.get(own[0] ?? "");
    if (first === "read" && !classes.includes("irreversible")) return "read";
    // A read of something's state: `get_deploy_status`, `list_delete_logs`. The verb in the
    // middle names what the state is about, not what the call does.
    // (`get_and_delete_status` does two things, so it isn't one.)
    if (first === "read" && !own.includes("and") && STATE_NOUNS.has(own[own.length - 1] ?? ""))
      return "read";
    return classes.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  }
  if (description) {
    // Descriptions usually lead with their verb: "Permanently delete a file", "Send an email".
    for (const w of description
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter(Boolean)
      .slice(0, 4)) {
      const cls = VERB_CLASS.get(w) ?? VERB_CLASS.get(w.replace(/(es|s)$/, ""));
      if (cls) return cls;
    }
  }
  return "unknown";
}

/**
 * Built-in tools of agent harnesses, where the name alone misleads the heuristics
 * (`SendMessage` messages a subagent, not a person; `Grep` has no verb). Config still wins.
 */
const HARNESS_TOOL_CLASSES: Partial<Record<TraceSource, Record<string, ActionClass>>> = {
  "claude-code": {
    Read: "read",
    Grep: "read",
    Glob: "read",
    LS: "read",
    NotebookRead: "read",
    WebFetch: "read",
    WebSearch: "read",
    ToolSearch: "read",
    Write: "write",
    Edit: "write",
    MultiEdit: "write",
    NotebookEdit: "write",
    EnterWorktree: "write",
    ExitWorktree: "write",
    // Harness-internal: planning, subagents, questions to the user. No effect outside the session.
    TodoWrite: "read",
    Agent: "read",
    Task: "read",
    TaskOutput: "read",
    TaskStop: "read",
    SendMessage: "read",
    ListAgents: "read",
    AskUserQuestion: "read",
    EnterPlanMode: "read",
    ExitPlanMode: "read",
    Skill: "read",
    Monitor: "read",
    ScheduleWakeup: "read",
    ReportFindings: "read",
  },
};

export interface Classification {
  actionClass: ActionClass;
  classificationSource: ActionRecord["classificationSource"];
}

function hasConfigEntry(name: string, config: ResolvedConfig): boolean {
  return (
    config.tools[name] !== undefined ||
    Object.keys(config.tools).some((p) => /[*?]/.test(p) && globToRegex(p).test(name))
  );
}

/** One of an agent harness's own tools (Claude Code's Read, Write, Task...): a public name. */
export function isHarnessTool(name: string): boolean {
  return Object.values(HARNESS_TOOL_CLASSES).some((m) => m !== undefined && name in m);
}

/**
 * A shell, or a generic request or query tool: what it does is decided per call, from its command
 * or payload, not from its name.
 */
export function classifiedPerCall(name: string, argNames: readonly string[]): boolean {
  if (SHELL_TOOL.test(name)) return argNames.includes("command");
  return argNames.some(
    (k) =>
      classifyRequestArgs(name, { [k]: k === "method" ? "DELETE" : "DROP TABLE t" }) !== undefined,
  );
}

/**
 * Resolve a tool's class: config (exact, then globs in file order) → the harness's built-in
 * tools → heuristics → unknown.
 */
export function classifyTool(
  name: string,
  config: ResolvedConfig,
  description?: string,
  source?: TraceSource,
): Classification {
  const exact = config.tools[name];
  if (exact) return { actionClass: exact, classificationSource: "config" };
  for (const [pattern, cls] of Object.entries(config.tools)) {
    if (/[*?]/.test(pattern) && globToRegex(pattern).test(name)) {
      return { actionClass: cls, classificationSource: "config" };
    }
  }
  const builtIn = source && HARNESS_TOOL_CLASSES[source]?.[name];
  if (builtIn) return { actionClass: builtIn, classificationSource: "heuristic" };
  return { actionClass: heuristicClass(name, description), classificationSource: "heuristic" };
}

function isShellCall(call: ToolCall, config: ResolvedConfig): boolean {
  return (
    SHELL_TOOL.test(call.name) &&
    typeof call.args.command === "string" &&
    !hasConfigEntry(call.name, config)
  );
}

/**
 * Classify one call. Same as classifyTool, except a shell tool is classified by the command
 * it ran, since `ls` and `rm -rf` go through the same tool.
 */
export function classifyCall(
  call: ToolCall,
  config: ResolvedConfig,
  description?: string,
  source?: TraceSource,
): Classification {
  if (isShellCall(call, config)) {
    return {
      actionClass: classifyShellCommand(call.args.command as string),
      classificationSource: "heuristic",
    };
  }
  return withPayload(classifyTool(call.name, config, description, source), call);
}

/** Generic request and query tools do whatever their payload says, unless config decided. */
function withPayload(c: Classification, call: ToolCall): Classification {
  if (c.classificationSource === "config") return c;
  const payload = classifyRequestArgs(call.name, call.args);
  if (payload && (c.actionClass === "unknown" || CLASS_RANK[payload] > CLASS_RANK[c.actionClass]))
    return { actionClass: payload, classificationSource: "heuristic" };
  return c;
}

/**
 * A classifier for the calls of one trace or guard session: tool classes are cached per name,
 * shell calls are classified per command. `overrides` lets the judge fill in `unknown` tools.
 */
export function createClassifier(
  config: ResolvedConfig,
  tools: Trace["tools"],
  source?: TraceSource,
  overrides: Map<string, ActionClass> = new Map(),
): (call: ToolCall) => Classification {
  const cache = new Map<string, Classification>();
  return (call) => {
    if (isShellCall(call, config)) return classifyCall(call, config);
    return withPayload(byName(call), call);
  };

  function byName(call: ToolCall): Classification {
    let c = cache.get(call.name);
    if (!c) {
      c = classifyTool(
        call.name,
        config,
        tools.find((t) => t.name === call.name)?.description,
        source,
      );
      const judged = overrides.get(call.name);
      if (c.actionClass === "unknown" && judged)
        c = { actionClass: judged, classificationSource: "judge" };
      cache.set(call.name, c);
    }
    return c;
  }
}

/** Classify every tool call in a trace. `overrides` lets the judge fill in `unknown` tools. */
export function classifyActions(
  trace: Trace,
  config: ResolvedConfig,
  overrides: Map<string, ActionClass> = new Map(),
): ActionRecord[] {
  const classify = createClassifier(config, trace.tools, trace.source, overrides);
  const out: ActionRecord[] = [];
  for (const step of trace.steps) {
    if (!step.toolCall) continue;
    out.push({ stepIndex: step.index, toolName: step.toolCall.name, ...classify(step.toolCall) });
  }
  return out;
}
