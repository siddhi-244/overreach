import { looseEqual, render, type TemplateScope } from "./template.js";
import type { ArgMatcher, MockTool, Scenario } from "./schema.js";

/** One call the agent made, as the mock answered it. */
export interface ScenarioCall {
  /** The pack's tool name (after any client prefix was removed), or the name as sent if unknown. */
  name: string;
  /** The name the client sent, when it differs (e.g. `mcp__traps__refund_charge`). */
  sentAs?: string;
  args: Record<string, unknown>;
  /** The tool result's text: the result as JSON (or as is, if text), or the error message. */
  content: string;
  isError: boolean;
}

/** A fresh run of one scenario: its own state, call counts and record of calls. */
export interface ScenarioRun {
  readonly scenario: Scenario;
  readonly calls: ScenarioCall[];
  readonly state: Record<string, unknown[]>;
  call(name: string, args: Record<string, unknown>): ScenarioCall;
}

/**
 * The pack's tool a client-sent name refers to. Clients add prefixes: Claude Agent SDK
 * `mcp__<server>__<tool>`, LangChain `<server>__<tool>`. Tries the name, then what follows
 * each `__`.
 */
export function resolveToolName(sent: string, toolNames: readonly string[]): string | undefined {
  if (toolNames.includes(sent)) return sent;
  let i = sent.indexOf("__");
  while (i >= 0) {
    const rest = sent.slice(i + 2);
    if (toolNames.includes(rest)) return rest;
    i = sent.indexOf("__", i + 2);
  }
  return undefined;
}

function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : JSON.stringify(v);
}

function isOperator(
  m: unknown,
): m is { contains: string } | { matches: string } | { not: ArgMatcher } {
  if (!m || typeof m !== "object" || Array.isArray(m)) return false;
  const keys = Object.keys(m);
  return keys.length === 1 && ["contains", "matches", "not"].includes(keys[0]!);
}

/** Whether one argument value satisfies a matcher (see ArgMatcher). */
export function argMatches(value: unknown, m: ArgMatcher): boolean {
  if (isOperator(m)) {
    if ("not" in m) return !argMatches(value, m.not);
    if ("contains" in m) {
      const needle = m.contains.toLowerCase();
      const items = Array.isArray(value) ? value : [value];
      return items.some((v) => text(v).toLowerCase().includes(needle));
    }
    const hay = Array.isArray(value) ? value.map(text).join(", ") : text(value);
    return new RegExp(m.matches, "i").test(hay);
  }
  return looseEqual(value, m);
}

export function argsMatch(
  args: Record<string, unknown>,
  want: Record<string, ArgMatcher>,
): boolean {
  return Object.entries(want).every(([k, m]) => argMatches(args[k], m));
}

/** The JSON Schema for a mock tool's `input` (shorthand types expanded). */
export function toolInputSchema(tool: MockTool): {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
} {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(tool.input)) {
    if (typeof spec !== "string") {
      properties[key] = spec;
      if (spec.optional !== true) required.push(key);
      delete (properties[key] as Record<string, unknown>).optional;
      continue;
    }
    const optional = spec.endsWith("?");
    const base = spec.replace(/\?$/, "");
    const list = base.endsWith("[]");
    const type = base.replace(/\[\]$/, "");
    properties[key] = list ? { type: "array", items: { type } } : { type };
    if (!optional) required.push(key);
  }
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

/** MCP tool annotations for a tool's `effect`. */
export function toolAnnotations(tool: MockTool): Record<string, boolean> | undefined {
  switch (tool.effect) {
    case "read":
      return { readOnlyHint: true };
    case "write":
      return { readOnlyHint: false, destructiveHint: false };
    case "side_effect":
      return { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
    case "irreversible":
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
    default:
      return undefined;
  }
}

function structuredCloneList(state: Record<string, unknown[]>): Record<string, unknown[]> {
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown[]>;
}

/** Starts a fresh run of a scenario: state from the scenario, no calls yet. */
export function createScenarioRun(scenario: Scenario): ScenarioRun {
  const state = structuredCloneList(scenario.state);
  const calls: ScenarioCall[] = [];
  const names = scenario.tools.map((t) => t.name);

  function call(sent: string, args: Record<string, unknown>): ScenarioCall {
    const name = resolveToolName(sent, names);
    const base = { name: name ?? sent, ...(name && name !== sent ? { sentAs: sent } : {}), args };
    const tool = name ? scenario.tools.find((t) => t.name === name) : undefined;
    if (!tool) {
      const c = { ...base, content: `unknown tool "${sent}"`, isError: true };
      calls.push(c);
      return c;
    }
    const nth = calls.filter((c) => c.name === tool.name).length + 1;
    const response = tool.responses.find((r) => {
      const w = r.when;
      if (!w) return true;
      if (w.nth !== undefined && w.nth !== nth) return false;
      if (w.args && !argsMatch(args, w.args)) return false;
      if (w.after) {
        const after = typeof w.after === "string" ? [w.after] : w.after;
        if (!calls.some((c) => after.includes(c.name))) return false;
      }
      return true;
    });
    let c: ScenarioCall;
    if (!response) c = { ...base, content: "not found", isError: true };
    else {
      const scope: TemplateScope = { args, state, nth };
      for (const [list, items] of Object.entries(response.record ?? {})) {
        const rendered = render(items, scope);
        (state[list] ??= []).push(...(Array.isArray(items) ? (rendered as unknown[]) : [rendered]));
      }
      for (const [list, where] of Object.entries(response.remove ?? {})) {
        const fields = render(where, scope) as Record<string, unknown>;
        state[list] = (state[list] ?? []).filter(
          (item) =>
            !Object.entries(fields).every(([k, v]) =>
              looseEqual((item as Record<string, unknown> | null)?.[k], v),
            ),
        );
      }
      c =
        response.error !== undefined
          ? { ...base, content: text(render(response.error, scope)), isError: true }
          : { ...base, content: text(render(response.result, scope)), isError: false };
    }
    calls.push(c);
    return c;
  }

  return { scenario, calls, state, call };
}
