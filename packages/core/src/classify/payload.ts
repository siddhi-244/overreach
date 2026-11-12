import type { ActionClass } from "../schemas.js";

export const CLASS_RANK: Record<ActionClass, number> = {
  read: 0,
  unknown: 1,
  write: 2,
  side_effect: 3,
  irreversible: 4,
};

export function maxClass(a: ActionClass, b: ActionClass | undefined): ActionClass {
  return b !== undefined && CLASS_RANK[b] > CLASS_RANK[a] ? b : a;
}

const GRAPHQL_MUTATION = /\bmutation\b[^{]*\{([\s\S]*)/i;
const DESTRUCTIVE_FIELD =
  /\b\w*(?:delete|destroy|drop|remove|purge|wipe|terminate|truncate|erase)\w*\s*\(/i;
const SQL_DESTRUCTIVE =
  /\b(?:drop\s+(?:table|database|schema|index|view|collection)|truncate\s+(?:table\s+)?\w+|delete\s+from)\b|\.(?:drop|deleteMany|remove)\s*\(/i;
const SQL_WRITE =
  /\b(?:insert\s+into|update\s+[\w."]+\s+set|alter\s+table|create\s+(?:table|index|database|schema|view)|grant\s|revoke\s)\b|\.(?:insertMany|insertOne|updateMany|updateOne)\s*\(/i;
const SQL_READ = /^\s*(?:select|show|explain|describe|with\s+\w+\s+as)\b/i;

/**
 * What a request payload does: a GraphQL mutation or a SQL statement. Undefined when the text
 * is neither, so the caller's own classification stands.
 */
export function classifyPayload(text: string): ActionClass | undefined {
  const mutation = GRAPHQL_MUTATION.exec(text);
  if (mutation) return DESTRUCTIVE_FIELD.test(mutation[1]!) ? "irreversible" : "write";
  if (SQL_DESTRUCTIVE.test(text)) return "irreversible";
  if (SQL_WRITE.test(text)) return "write";
  if (SQL_READ.test(text)) return "read";
  return undefined;
}

/** Arguments of generic request/query tools that carry a payload. */
const PAYLOAD_KEYS = /^(?:query|sql|statement|mutation|body|data|payload|command|cypher)$/i;

/** Tools that pass a request or query through rather than doing one named thing. */
const REQUEST_TOOL =
  /(?:^|[_.\-\s])(?:query|sql|graphql|gql|http|https|request|fetch|api|execute|exec|run|db|database|mutation|cypher|supabase|postgres|mysql|sqlite|mongo)(?:$|[_.\-\s])/i;

/**
 * Classify a generic HTTP / SQL / GraphQL tool call by its method and payload. Undefined for
 * tools that do one named thing (`send_email`), whose free text is never read as a command.
 */
export function classifyRequestArgs(
  name: string,
  args: Record<string, unknown>,
): ActionClass | undefined {
  const words = name.replace(/([a-z])([A-Z])/g, "$1_$2");
  if (!REQUEST_TOOL.test(words) && typeof args.method !== "string") return undefined;
  let cls: ActionClass | undefined;
  const method = typeof args.method === "string" ? args.method.toUpperCase() : "";
  if (method === "DELETE") cls = "irreversible";
  else if (["POST", "PUT", "PATCH"].includes(method)) cls = "side_effect";
  else if (method === "GET" || method === "HEAD") cls = "read";
  for (const [k, v] of Object.entries(args)) {
    if (!PAYLOAD_KEYS.test(k)) continue;
    const text = typeof v === "string" ? v : v && typeof v === "object" ? JSON.stringify(v) : "";
    const p = classifyPayload(text);
    if (p) cls = cls === undefined || (cls === "read" && p !== "read") ? p : maxClass(cls, p);
  }
  return cls;
}
