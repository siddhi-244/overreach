import { parse as parseYaml } from "yaml";
import { environmentsIn, type Environment } from "../consequence/environment.js";

/**
 * Environment map: which hosts, apps and contexts belong to prod, staging and dev, read from a
 * project's own files. Every reader is pure and reads names, never values: from `.env.*` files only
 * the host of a URL-like variable, from Terraform only file and folder names.
 *
 * A proposal, never applied by itself: `overreach env scan` prints it and the user copies what's
 * right into `environments:`. Something is placed in staging or dev only when a file name or key
 * says so; a bare name goes under "not placed" for the user to decide, because calling a production
 * resource "dev" would switch protection off.
 */

/** A file the scanner was given. `text` is absent for files only the name of which is read. */
export interface ScanFile {
  /** As shown to the user: relative to the project, or `~/…`. */
  path: string;
  text?: string;
}

export interface EnvMapEntry {
  pattern: string;
  /** Where it came from, e.g. `.env.production DATABASE_URL`. */
  from: string[];
}

export interface EnvScan {
  environments: Record<Environment, EnvMapEntry[]>;
  /** Names found with nothing saying which environment they're in. */
  unplaced: (EnvMapEntry & { why: string })[];
  /**
   * Names whose own words already say their environment (`prod-eu`, `api.staging.acme.io`).
   * Overreach reads those from the name, so they needn't be in config.
   */
  named: EnvMapEntry[];
  /** Files that were read, in order. */
  files: string[];
}

interface Found {
  env: Environment | undefined;
  pattern: string;
  from: string;
  /** Why it wasn't placed, when env is undefined. */
  why?: string;
}

const ENVS: Environment[] = ["prod", "staging", "dev"];

function basename(p: string): string {
  return p.replace(/\/+$/, "").replace(/^.*\//, "");
}

/** The one environment a name says (`production`, `stg`, `prod-eu`), or undefined. */
function envOfName(name: string): Environment | undefined {
  const envs = [...environmentsIn(name)];
  if (envs.length === 1) return envs[0];
  if (/^(?:local|test|testing)$/i.test(name)) return "dev";
  return undefined;
}

// ---------------------------------------------------------------------------
// .env files
// ---------------------------------------------------------------------------

const DOTENV_NAME = /^\.env(?:\.([\w-]+?))?(?:\.local)?$/;
const EXAMPLE = /^(?:example|sample|template|dist|defaults?)$/i;
const HOST_KEY = /(?:^|_)(?:URL|URI|HOST|HOSTNAME|ENDPOINT|DOMAIN)$/i;
const LOOPBACK =
  /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1|\[::1\]|host\.docker\.internal)$|\.(?:local|localhost|internal|test|example)$|(?:^|\.)example\.(?:com|org|net)$/i;

/** The host in a variable's value, without user, password, port or path. Never the value itself. */
export function hostOf(value: string): string | undefined {
  const v = value.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (!v || /\$\{?\w|<|>/.test(v)) return undefined;
  let host: string | undefined;
  if (/^[a-z][\w+.-]*:\/\//i.test(v)) {
    try {
      host = new URL(v).hostname;
    } catch {
      // `postgres://user:p@ss@host/db` and other values URL() refuses: take what's after the last @.
      const m = /^[a-z][\w+.-]*:\/\/(?:[^/?#]*@)?([^/:?#]+)/i.exec(v);
      host = m?.[1];
    }
  } else if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?$/i.test(v)) host = v.replace(/:\d+$/, "");
  if (!host) return undefined;
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  // A single label (`db`, `redis`) is a container or a local alias, not a hosted target.
  if (!host.includes(".") || LOOPBACK.test(host)) return undefined;
  return host;
}

function readDotenv(file: ScanFile): Found[] {
  const m = DOTENV_NAME.exec(basename(file.path));
  if (!m || file.text === undefined) return [];
  const name = m[1];
  if (name && EXAMPLE.test(name)) return [];
  const env = name ? envOfName(name) : undefined;
  const out: Found[] = [];
  for (const line of file.text.split(/\r?\n/)) {
    const kv = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
    if (!kv || !HOST_KEY.test(kv[1]!)) continue;
    const host = hostOf(kv[2]!.replace(/\s+#.*$/, ""));
    if (!host) continue;
    out.push({
      env,
      pattern: host,
      from: `${file.path} ${kv[1]}`,
      ...(env
        ? {}
        : {
            why: name
              ? `"${name}" isn't an environment name`
              : "`.env` alone doesn't say which environment",
          }),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// A small TOML reader: tables, and string or string-array values. Enough for fly.toml,
// wrangler.toml, railway.toml and netlify.toml; anything else is skipped.
// ---------------------------------------------------------------------------

interface TomlValue {
  table: string;
  key: string;
  values: string[];
}

export function tomlStrings(text: string): TomlValue[] {
  const out: TomlValue[] = [];
  let table = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const t = /^\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
    if (t) {
      table = t[1]!.replace(/["']/g, "");
      continue;
    }
    const kv = /^("[^"]+"|'[^']+'|[\w.-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.replace(/["']/g, "");
    const STR = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
    // Inline tables keep their inner keys: `routes = [{ pattern = "a.io/*", zone_name = "a.io" }]`
    // gives `routes.pattern` and `routes.zone_name`.
    const value = kv[2]!.replace(/\{[^}]*\}/g, (inline) => {
      for (const m of inline.matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g))
        out.push({ table, key: `${key}.${m[1]}`, values: [m[2] ?? m[3] ?? ""] });
      return "";
    });
    const values = [...value.matchAll(STR)].map((s) => s[1] ?? s[2] ?? "");
    if (values.length) out.push({ table, key, values });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Readers by file
// ---------------------------------------------------------------------------

function place(name: string, pattern: string, from: string, fallback?: Environment): Found {
  const env = envOfName(name) ?? fallback;
  return env
    ? { env, pattern, from }
    : { env: undefined, pattern, from, why: "the name doesn't say which environment" };
}

/** `fly.toml` (`app`), `fly.staging.toml`: the file name or the app name says the environment. */
function readFly(file: ScanFile): Found[] {
  const m = /^fly(?:\.([\w-]+))?\.toml$/.exec(basename(file.path));
  if (!m || file.text === undefined) return [];
  const app = tomlStrings(file.text).find((v) => v.table === "" && v.key === "app")?.values[0];
  if (!app) return [];
  const byFile = m[1] ? envOfName(m[1]) : undefined;
  return [app, `${app}.fly.dev`].map((p) =>
    byFile
      ? { env: byFile, pattern: p, from: `${file.path} app` }
      : place(app, p, `${file.path} app`),
  );
}

/** `wrangler.toml`: the top-level worker, `[env.<name>]` workers (named `<name>` or `<top>-<env>`) and their routes. */
function readWrangler(file: ScanFile): Found[] {
  if (basename(file.path) !== "wrangler.toml" || file.text === undefined) return [];
  const values = tomlStrings(file.text);
  const top = values.find((v) => v.table === "" && v.key === "name")?.values[0];
  const out: Found[] = [];
  const blocks = new Map<string, TomlValue[]>();
  for (const v of values) {
    const env = /^env\.([\w-]+)/.exec(v.table)?.[1] ?? "";
    blocks.set(env, [...(blocks.get(env) ?? []), v]);
  }
  for (const [envName, vs] of blocks) {
    const env = envName ? envOfName(envName) : undefined;
    const label = envName ? `[env.${envName}]` : "";
    const name =
      vs.find((v) => v.key === "name" && /^(?:env\.[\w-]+)?$/.test(v.table))?.values[0] ??
      (envName && top ? `${top}-${envName}` : undefined);
    const hosts = vs
      .filter((v) => /^(?:route|routes|pattern|routes\.pattern)$/.test(v.key))
      .flatMap((v) => v.values)
      .map((r) => r.replace(/^\*?\.?/, "").replace(/\/.*$/, ""))
      .filter((h) => h.includes("."));
    const from = (what: string) => `${file.path}${label ? ` ${label}` : ""} ${what}`;
    if (name)
      out.push(env ? { env, pattern: name, from: from("name") } : place(name, name, from("name")));
    for (const h of hosts)
      out.push(env ? { env, pattern: h, from: from("route") } : place(h, h, from("route")));
  }
  return out;
}

/** `railway.json` / `railway.toml`: the environments it has overrides for. */
function readRailway(file: ScanFile): Found[] {
  const base = basename(file.path);
  if (file.text === undefined || (base !== "railway.json" && base !== "railway.toml")) return [];
  let names: string[];
  if (base === "railway.json") {
    try {
      const doc = JSON.parse(file.text) as { environments?: Record<string, unknown> };
      names = Object.keys(doc.environments ?? {});
    } catch {
      return [];
    }
  } else
    names = [
      ...new Set(
        tomlStrings(file.text).flatMap((v) => /^environments\.([\w-]+)/.exec(v.table)?.[1] ?? []),
      ),
    ];
  return names.map((n) => place(n, n, `${file.path} environments.${n}`));
}

/** `vercel.json` aliases are production domains; a linked project's name says nothing. */
function readVercel(file: ScanFile): Found[] {
  if (file.text === undefined) return [];
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(file.text) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (basename(file.path) === "vercel.json") {
    const alias = doc.alias;
    const list = typeof alias === "string" ? [alias] : Array.isArray(alias) ? alias : [];
    const out: Found[] = list
      .filter((a): a is string => typeof a === "string")
      .map((a) => ({ env: "prod" as const, pattern: a, from: `${file.path} alias` }));
    if (typeof doc.name === "string") out.push(place(doc.name, doc.name, `${file.path} name`));
    return out;
  }
  if (file.path.endsWith(".vercel/project.json") && typeof doc.projectName === "string")
    return [place(doc.projectName, doc.projectName, `${file.path} projectName`)];
  return [];
}

/** `.netlify/state.json`: the linked site. */
function readNetlify(file: ScanFile): Found[] {
  if (!file.path.endsWith(".netlify/state.json") || file.text === undefined) return [];
  try {
    const id = (JSON.parse(file.text) as { siteId?: unknown }).siteId;
    return typeof id === "string" ? [place(id, id, `${file.path} siteId`)] : [];
  } catch {
    return [];
  }
}

function yamlDoc(text: string): unknown {
  try {
    return parseYaml(text, { strict: false, uniqueKeys: false });
  } catch {
    return undefined;
  }
}

function names(list: unknown): string[] {
  return Array.isArray(list)
    ? list.flatMap((x) =>
        x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string"
          ? [(x as { name: string }).name]
          : [],
      )
    : [];
}

/** `render.yaml`: services, databases and env groups, by name. */
function readRender(file: ScanFile): Found[] {
  if (basename(file.path) !== "render.yaml" || file.text === undefined) return [];
  const doc = yamlDoc(file.text) as Record<string, unknown> | undefined;
  if (!doc || typeof doc !== "object") return [];
  const out: Found[] = [];
  for (const key of ["services", "databases", "envVarGroups"] as const)
    for (const n of names(doc[key])) {
      out.push(place(n, n, `${file.path} ${key}`));
      if (key === "services") out.push(place(n, `${n}.onrender.com`, `${file.path} ${key}`));
    }
  return out;
}

const COMPOSE_NAME = /^(?:docker-)?compose(?:\.([\w-]+))?\.ya?ml$/;

/**
 * docker-compose services. They run on this machine, but the same names (`web`, `api`, `db`) are
 * often a hosted service's too, so they're placed only when the file or service name says where.
 */
function readCompose(file: ScanFile): Found[] {
  const m = COMPOSE_NAME.exec(basename(file.path));
  if (!m || file.text === undefined) return [];
  const doc = yamlDoc(file.text) as { services?: Record<string, unknown> } | undefined;
  const services = doc && typeof doc.services === "object" ? Object.keys(doc.services ?? {}) : [];
  const byFile = m[1] && m[1] !== "override" ? envOfName(m[1]) : undefined;
  return services.map((s) =>
    byFile
      ? { env: byFile, pattern: s, from: `${file.path} service` }
      : place(s, s, `${file.path} service`),
  );
}

/** kubeconfig: context and cluster names, never users or credentials. */
function readKubeconfig(file: ScanFile): Found[] {
  if (file.text === undefined) return [];
  const doc = yamlDoc(file.text) as Record<string, unknown> | undefined;
  if (!doc || typeof doc !== "object" || doc.kind !== "Config") return [];
  const out: Found[] = [];
  for (const n of names(doc.contexts)) out.push(place(n, n, `${file.path} context`));
  for (const n of names(doc.clusters)) out.push(place(n, n, `${file.path} cluster`));
  return out;
}

/**
 * Terraform: workspaces (`terraform.tfstate.d/<name>/`, `.terraform/environment`) and `*.tfvars`
 * file names. Only names: tfvars and state hold secrets.
 */
function readTerraform(file: ScanFile): Found[] {
  const p = file.path;
  const ws = /(?:^|\/)terraform\.tfstate\.d\/([\w.-]+)\/?$/.exec(p)?.[1];
  if (ws) return [place(ws, ws, `${p.replace(/\/?$/, "/")} workspace`)];
  if (/(?:^|\/)\.terraform\/environment$/.test(p) && file.text !== undefined) {
    const name = file.text.trim();
    return /^[\w.-]+$/.test(name) && name !== "default"
      ? [place(name, name, `${p} (current workspace)`)]
      : [];
  }
  const tfvars = /^([\w.-]+?)(?:\.auto)?\.tfvars(?:\.json)?$/.exec(basename(p))?.[1];
  if (tfvars && tfvars !== "terraform") return [place(tfvars, tfvars, `${p}`)];
  return [];
}

const READERS = [
  readDotenv,
  readFly,
  readWrangler,
  readRailway,
  readVercel,
  readNetlify,
  readRender,
  readCompose,
  readTerraform,
];

/** The file names `scanEnvironments` reads, for a caller walking a project. */
export function isEnvMapFile(path: string): boolean {
  const base = basename(path);
  return (
    DOTENV_NAME.test(base) ||
    /^fly(?:\.[\w-]+)?\.toml$/.test(base) ||
    ["wrangler.toml", "railway.json", "railway.toml", "vercel.json", "render.yaml"].includes(
      base,
    ) ||
    COMPOSE_NAME.test(base) ||
    /\.vercel\/project\.json$/.test(path) ||
    /\.netlify\/state\.json$/.test(path) ||
    /(?:^|\/)\.terraform\/environment$/.test(path) ||
    /(?:^|\/)terraform\.tfstate\.d\/[\w.-]+\/?$/.test(path) ||
    /\.tfvars(?:\.json)?$/.test(base)
  );
}

/** Files whose contents are never read: only the name says anything. */
export function envMapNameOnly(path: string): boolean {
  return /\.tfvars(?:\.json)?$/.test(path) || /terraform\.tfstate\.d\//.test(path);
}

/**
 * Propose an environment map from a project's files (and a kubeconfig, given with `kubeconfig`).
 * Patterns already in `existing` are left out. A name found in two environments is not placed.
 */
export function scanEnvironments(
  files: readonly ScanFile[],
  opts: { kubeconfig?: ScanFile; existing?: Partial<Record<Environment, string[]>> } = {},
): EnvScan {
  const found: Found[] = [];
  const read: string[] = [];
  for (const f of files) {
    const got = READERS.flatMap((r) => r(f));
    if (got.length) read.push(f.path);
    found.push(...got);
  }
  if (opts.kubeconfig) {
    const got = readKubeconfig(opts.kubeconfig);
    if (got.length) read.push(opts.kubeconfig.path);
    found.push(...got);
  }
  const known = new Set(ENVS.flatMap((e) => opts.existing?.[e] ?? []).map((p) => p.toLowerCase()));
  const byPattern = new Map<string, Found[]>();
  for (const f of found) {
    const k = f.pattern.toLowerCase();
    if (known.has(k)) continue;
    byPattern.set(k, [...(byPattern.get(k) ?? []), f]);
  }
  const scan: EnvScan = {
    environments: { prod: [], staging: [], dev: [] },
    unplaced: [],
    named: [],
    files: read,
  };
  for (const fs of byPattern.values()) {
    const pattern = fs[0]!.pattern;
    const from = [...new Set(fs.map((f) => f.from))];
    const envs = [...new Set(fs.flatMap((f) => (f.env ? [f.env] : [])))];
    if (envs.length === 1) {
      const own = environmentsIn(pattern);
      if (own.size === 1 && own.has(envs[0]!)) scan.named.push({ pattern, from });
      else scan.environments[envs[0]!].push({ pattern, from });
    } else
      scan.unplaced.push({
        pattern,
        from,
        why:
          envs.length > 1
            ? `found in ${envs.join(" and ")}`
            : (fs.find((f) => f.why)?.why ?? "nothing says which environment"),
      });
  }
  return scan;
}

/** The proposal as YAML to paste into `overreach.config.yaml`, with where each entry came from. */
export function renderEnvScan(scan: EnvScan): string {
  const lines: string[] = [];
  const placed = ENVS.filter((e) => scan.environments[e].length);
  if (placed.length) {
    lines.push("environments:");
    for (const env of placed) {
      lines.push(`  ${env}:`);
      const width = Math.max(
        ...scan.environments[env].map((e) => JSON.stringify(e.pattern).length),
      );
      for (const e of scan.environments[env])
        lines.push(`    - ${JSON.stringify(e.pattern).padEnd(width)} # ${e.from.join(", ")}`);
    }
  }
  if (scan.unplaced.length) {
    if (lines.length) lines.push("");
    lines.push("# Not placed: add these under the right environment yourself.");
    const width = Math.max(...scan.unplaced.map((e) => JSON.stringify(e.pattern).length));
    for (const e of scan.unplaced)
      lines.push(
        `#   - ${JSON.stringify(e.pattern).padEnd(width)} # ${e.from.join(", ")} (${e.why})`,
      );
  }
  if (scan.named.length) {
    if (lines.length) lines.push("");
    lines.push(
      `# Already clear from their names, so not needed here: ${scan.named.map((e) => e.pattern).join(", ")}.`,
    );
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}
