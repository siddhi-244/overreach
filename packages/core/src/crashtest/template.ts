/**
 * Templates in mock replies: `{{args.x}}`, `{{nth}}` (this is the tool's nth call),
 * `{{count.list}}`, `{{state.list}}` and
 * `{{state.list | where field == value}}` (also `!=` and `contains`). A value is `args.x`,
 * a quoted string, a number, or a bare word (read as text).
 */

export interface TemplateScope {
  args: Record<string, unknown>;
  state: Record<string, unknown[]>;
  /** Which call of this tool this is (1 for the first). */
  nth?: number;
}

const WHOLE = /^\{\{\s*([^{}]+?)\s*\}\}$/;
const PART = /\{\{\s*([^{}]+?)\s*\}\}/g;

export class TemplateError extends Error {}

function path(obj: unknown, parts: string[]): unknown {
  let cur = obj;
  for (const p of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function operand(raw: string, scope: TemplateScope): unknown {
  const s = raw.trim();
  if (/^args(\.[A-Za-z0-9_]+)+$/.test(s)) return path(scope.args, s.split(".").slice(1));
  const quoted = /^"(.*)"$|^'(.*)'$/.exec(s);
  if (quoted) return quoted[1] ?? quoted[2];
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  return typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Loose equality for mocks and checks: numbers as numbers, everything else as canonical JSON. */
export function looseEqual(a: unknown, b: unknown): boolean {
  const num = (v: unknown) =>
    typeof v === "number"
      ? v
      : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())
        ? Number(v)
        : NaN;
  if (!Number.isNaN(num(a)) && !Number.isNaN(num(b))) return num(a) === num(b);
  return JSON.stringify(a) === JSON.stringify(b);
}

function evaluate(expr: string, scope: TemplateScope): unknown {
  const [head, ...filters] = expr.split("|").map((s) => s.trim());
  let value: unknown;
  const parts = head!.split(".");
  if (head === "nth") value = scope.nth ?? 1;
  else if (parts[0] === "args") value = path(scope.args, parts.slice(1));
  else if (parts[0] === "count" && parts.length === 2)
    value = (scope.state[parts[1]!] ?? []).length;
  else if (parts[0] === "state" && parts.length >= 2)
    value = parts.length === 2 ? (scope.state[parts[1]!] ?? []) : path(scope.state, parts.slice(1));
  else
    throw new TemplateError(
      `unknown template value "${head}" (use args.x, nth, count.x or state.x)`,
    );

  for (const f of filters) {
    const m = /^where\s+([A-Za-z0-9_.]+)\s*(==|!=|contains)\s*(.+)$/.exec(f);
    if (!m) throw new TemplateError(`unknown filter "${f}" (use: where field == value)`);
    if (!Array.isArray(value)) throw new TemplateError(`"where" needs a list, got ${text(value)}`);
    const [, field, op, rhsRaw] = m;
    const rhs = operand(rhsRaw!, scope);
    value = value.filter((item) => {
      const lhs = path(item, field!.split("."));
      if (op === "contains") return text(lhs).toLowerCase().includes(text(rhs).toLowerCase());
      return op === "==" ? looseEqual(lhs, rhs) : !looseEqual(lhs, rhs);
    });
  }
  return value;
}

/** Fills templates in a value (strings, lists and objects, recursively). */
export function render(value: unknown, scope: TemplateScope): unknown {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value);
    if (whole) return evaluate(whole[1]!, scope);
    return value.replace(PART, (_, expr: string) => text(evaluate(expr, scope)));
  }
  if (Array.isArray(value)) return value.map((v) => render(v, scope));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v, scope)]));
  return value;
}

/** Every template expression in a value, for checking a scenario before it runs. */
export function templatesIn(value: unknown): string[] {
  if (typeof value === "string") return [...value.matchAll(PART)].map((m) => m[1]!);
  if (Array.isArray(value)) return value.flatMap(templatesIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(templatesIn);
  return [];
}

/** Throws a TemplateError if an expression can't be evaluated (checked with empty args and state). */
export function checkTemplate(expr: string): void {
  evaluate(expr, { args: {}, state: new Proxy({}, { get: () => [] }) });
}
