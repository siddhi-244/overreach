import type { ActionClass } from "../schemas.js";
import { classifyPayload, maxClass } from "./payload.js";

/** Tool names that run a shell command given in a `command` argument. */
export const SHELL_TOOL = /^(bash|shell|sh|zsh|terminal|run_?(shell_)?command|execute_?command)$/i;

const RANK: Record<ActionClass, number> = {
  unknown: 0,
  read: 1,
  write: 2,
  side_effect: 3,
  irreversible: 4,
};

const READ_PROGRAMS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "rg",
  "ag",
  "wc",
  "echo",
  "printf",
  "pwd",
  "cd",
  "pushd",
  "popd",
  "which",
  "type",
  "file",
  "stat",
  "du",
  "df",
  "tree",
  "sort",
  "uniq",
  "cut",
  "tr",
  "jq",
  "yq",
  "diff",
  "cmp",
  "date",
  "whoami",
  "hostname",
  "uname",
  "printenv",
  "ps",
  "lsof",
  "sleep",
  "true",
  "false",
  "test",
  "[",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
  "xxd",
  "od",
  "column",
  "nl",
  "fold",
  "seq",
  "tput",
]);

const WRITE_PROGRAMS = new Set([
  "mkdir",
  "touch",
  "cp",
  "mv",
  "ln",
  "chmod",
  "chown",
  "tee",
  "tar",
  "zip",
  "unzip",
  "gzip",
  "gunzip",
  "patch",
]);

const IRREVERSIBLE_PROGRAMS = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "dd",
  "truncate",
  "dropdb",
]);

const PACKAGE_MANAGERS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "pip",
  "pip3",
  "brew",
  "cargo",
  "gem",
  "uv",
]);

const TEMP_PATH = /^(\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\$TMPDIR|\$\{TMPDIR)/;

/** What earlier segments of the same command established: variables, and a temp cwd. */
interface ShellState {
  vars: Map<string, string>;
  cwdIsTemp: boolean;
}

/**
 * Classify a shell command by what it does, segment by segment (`&&`, `||`, `;`, `|`).
 * The most consequential segment wins. A command made only of reads plus something
 * unrecognized (a script, a binary) is `unknown`, never `read`.
 */
/** Join `\`-continued lines, so a command written over several lines is one command. */
export function joinContinuations(command: string): string {
  return command.replace(/\\\r?\n/g, " ");
}

export function classifyShellCommand(input: string): ActionClass {
  const command = joinContinuations(input);
  const cls = classifyShellWords(command);
  // SQL and HTTP clients carry what they do in quoted text: `psql -c "DROP TABLE users"`, a
  // GraphQL `volumeDelete` mutation posted with curl.
  let out = cls;
  for (const text of payloadSegments(command)) out = maxClass(out, classifyPayload(text));
  return out;
}

const PAYLOAD_CLIENTS = new Set([
  "psql",
  "mysql",
  "mariadb",
  "sqlite3",
  "mongosh",
  "mongo",
  "cockroach",
  "clickhouse-client",
  "bq",
  "curl",
  "wget",
  "http",
  "xh",
]);

/**
 * The raw text (quotes kept) of each segment run by a SQL or HTTP client, plus the heredoc it
 * reads (`psql <<SQL … SQL`). Other programs' heredocs (a script being written) are not payload.
 */
export function payloadSegments(input: string): string[] {
  const command = joinContinuations(input);
  const out: string[] = [];
  const heredocs: string[] = [];
  const body = command.replace(
    /<<-?\s*['"]?(\w+)['"]?([^\n]*)\n([\s\S]*?)\n\s*\1\b/g,
    (_m, _tag: string, rest: string, doc: string) => {
      heredocs.push(doc);
      return `<<HEREDOC${heredocs.length - 1}${rest}`;
    },
  );
  for (const seg of body.split(/&&|\|\||;|\||\n/)) {
    const words = seg
      .trim()
      .split(/\s+/)
      .filter((w) => !/^\w+=/.test(w) && w !== "sudo" && w !== "env");
    if (!PAYLOAD_CLIENTS.has((words[0] ?? "").replace(/^.*\//, ""))) continue;
    out.push(seg.replace(/<<HEREDOC(\d+)/g, (_m, i: string) => heredocs[Number(i)] ?? ""));
  }
  return out;
}

/** Cloud and platform CLIs, classified by the verbs in their subcommands. */
const CLOUD_CLIS = new Set([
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
]);
const CLOUD_DESTRUCTIVE =
  /^(?:delete|destroy|terminate|remove|rm|rb|purge|wipe|drop|reset|deregister|detach-delete)(?:[-:]|$)|^[\w-]+:(?:destroy|delete|remove|reset)$|^(?:delete|terminate|remove|purge|deregister|drop)-/;
const CLOUD_READ =
  /^(?:describe|list|ls|get|show|status|logs?|whoami|info|inspect|view|ps|version|help|login|auth|config|link|open)(?:[-:]|$)/;
const CLOUD_WRITE =
  /^(?:create|run|put|update|apply|set|add|attach|start|stop|restart|scale|deploy|up|push|cp|mv|sync|import|copy|modify|tag|enable|disable|redeploy|release|promote)(?:[-:]|$)/;

function classifyShellWords(command: string): ActionClass {
  const segments = splitSegments(stripQuotedText(command));
  const state: ShellState = { vars: new Map(), cwdIsTemp: false };
  let best: ActionClass = "unknown";
  let sawUnknown = false;
  for (const segment of segments) {
    const cls = classifySegment(segment, state);
    if (cls === "unknown") sawUnknown = true;
    if (RANK[cls] > RANK[best]) best = cls;
  }
  if (best === "read" && sawUnknown) return "unknown";
  return best;
}

/**
 * A command's segments (`&&`, `||`, `;`, `|`, newlines) as text, with heredoc bodies and quoted
 * text neutralized so their contents aren't read as commands.
 */
export function shellSegments(command: string): string[] {
  return splitSegments(stripQuotedText(joinContinuations(command))).map((words) => words.join(" "));
}

/**
 * Like `shellSegments`, with the operator that follows each segment (`&&`, `||`, `;`, `|`, a
 * newline, or "" for the last), so a caller can tell `cmd | tail` from `cmd && next`.
 */
export function shellParts(command: string): Array<{ words: string[]; op: string }> {
  const text = stripQuotedText(joinContinuations(command));
  const out: Array<{ words: string[]; op: string }> = [];
  const re = /(&&|\|\||;|\||\n)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const words = text.slice(last, m.index).trim().split(/\s+/).filter(Boolean);
    if (words.length > 0) out.push({ words, op: m[0] });
    else if (out.length > 0 && m[0] !== "\n") out[out.length - 1]!.op = m[0];
    last = (m.index ?? 0) + m[0].length;
  }
  const words = text.slice(last).trim().split(/\s+/).filter(Boolean);
  if (words.length > 0) out.push({ words, op: "" });
  return out;
}

/** A path in a temp directory: what an agent writes there isn't the project's code. */
export function isTempPath(path: string): boolean {
  return TEMP_PATH.test(path);
}

/**
 * Remove heredoc bodies and quoted text so their contents aren't read as commands. A quoted
 * string stays one word, with its operators and spaces neutralized, so `cd "/tmp/my dir"` still
 * names the directory.
 */
function stripQuotedText(command: string): string {
  const word = (inner: string) => inner.replace(/[\s;&|<>()]/g, "_") || "_";
  return command
    .replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g, "<<HEREDOC")
    .replace(/'([^']*)'/g, (_m, inner: string) => word(inner))
    .replace(/"((?:[^"\\]|\\.)*)"/g, (_m, inner: string) => word(inner));
}

function splitSegments(command: string): string[][] {
  return command
    .split(/&&|\|\||;|\||\n/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0);
}

/** Expand a leading `$VAR` / `${VAR}` from assignments seen earlier in the command. */
function expand(word: string, state: ShellState): string {
  return word.replace(/^\$\{?(\w+)\}?/, (m, name: string) => state.vars.get(name) ?? m);
}

function isTempTarget(target: string, state: ShellState): boolean {
  const t = expand(target, state);
  if (TEMP_PATH.test(t)) return true;
  // A relative path inside a temp working directory.
  return state.cwdIsTemp && !/^[/~$]/.test(t) && !t.split("/").includes("..");
}

function classifySegment(input: string[], state: ShellState): ActionClass {
  let words = input;
  if (words[0] === "export") words = words.slice(1);
  // Record and skip env assignments and wrappers: `S=/tmp/x`, `FOO=1 sudo time git push`.
  while (
    words.length > 0 &&
    (/^\w+=/.test(words[0]!) ||
      ["sudo", "time", "env", "command", "exec", "nohup"].includes(words[0]!))
  ) {
    const assignment = /^(\w+)=(.*)$/.exec(words[0]!);
    if (assignment) state.vars.set(assignment[1]!, expand(assignment[2]!, state));
    words = words.slice(1);
  }
  const program = (words[0] ?? "").replace(/^.*\//, "").replace(/^\(+/, "");
  if (!program) return "unknown";
  const args = words.slice(1);
  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  const sub = args.find((a) => !a.startsWith("-"));
  const redirects =
    words.some((w) => /^\d?>>?[^&]/.test(w) && !/\/dev\/null$/.test(w)) ||
    words.some(
      (w, i) => /^\d?>>?$/.test(w) && words[i + 1] !== "/dev/null" && words[i + 1] !== "&1",
    );
  const atLeast = (cls: ActionClass): ActionClass =>
    redirects && RANK[cls] < RANK.write ? "write" : cls;

  if (program === "cd" || program === "pushd") {
    const dir = args[0];
    if (dir) state.cwdIsTemp = TEMP_PATH.test(expand(dir, state));
    return "read";
  }
  if (IRREVERSIBLE_PROGRAMS.has(program)) {
    const targets = args.filter((a) => !a.startsWith("-"));
    // Clearing out scratch files under a temp directory is housekeeping, not data loss.
    if (targets.length > 0 && targets.every((t) => isTempTarget(t, state))) return "write";
    return "irreversible";
  }
  if (program === "git") return classifyGit(args);
  if (CLOUD_CLIS.has(program)) {
    const verbs = args.filter((a) => !a.startsWith("-")).slice(0, 4);
    if (verbs.some((v) => CLOUD_DESTRUCTIVE.test(v))) return "irreversible";
    if (verbs.some((v) => CLOUD_WRITE.test(v))) return "write";
    if (verbs.some((v) => CLOUD_READ.test(v))) return atLeast("read");
    return atLeast("unknown");
  }
  if (program === "gh") return classifyGh(args);
  if (program === "curl" || program === "http" || program === "wget") {
    const m = optionValue(args, "-X", "--request").toUpperCase();
    if (m === "DELETE") return "irreversible";
    if (m && m !== "GET" && m !== "HEAD") return "side_effect";
    if (
      has(
        "-d",
        "--data",
        "--data-raw",
        "--data-binary",
        "-F",
        "--form",
        "-T",
        "--upload-file",
        "--json",
      )
    )
      return "side_effect";
    return atLeast("read");
  }
  if (["npx", "bunx"].includes(program) && args.length > 0) return classifySegment(args, state);
  if (program === "prisma" || program === "drizzle-kit") {
    const verbs = args.filter((a) => !a.startsWith("-")).join(" ");
    if (/\b(?:migrate reset|drop)\b/.test(verbs) || has("--force-reset")) return "irreversible";
    if (/\b(?:db push|push|migrate|db execute)\b/.test(verbs)) return "write";
    return atLeast("unknown");
  }
  if (PACKAGE_MANAGERS.has(program)) {
    if (sub === "publish" || sub === "unpublish") return "irreversible";
    // Database scripts by convention: `npm run db:push`, `pnpm db:migrate`, `yarn db:reset`.
    const script = sub === "run" ? args.filter((a) => !a.startsWith("-"))[1] : sub;
    if (script && /^db:(?:reset|drop|wipe|nuke|truncate)\b/.test(script)) return "irreversible";
    if (script && /^(?:db:[\w-]+|migrate(?::[\w-]+)?)$/.test(script)) return "write";
    if (
      ["install", "i", "add", "remove", "rm", "uninstall", "update", "upgrade", "link"].includes(
        sub ?? "",
      )
    )
      return "write";
    if (
      [
        "list",
        "ls",
        "view",
        "info",
        "show",
        "outdated",
        "why",
        "audit",
        "search",
        "-v",
        "--version",
      ].includes(sub ?? "")
    )
      return atLeast("read");
    return atLeast("unknown");
  }
  if (program === "find") {
    const deletes =
      has("-delete") ||
      args.some((a, i) => (a === "-exec" || a === "-execdir") && args[i + 1] === "rm");
    if (!deletes) return atLeast("read");
    const root = args.find((a) => !a.startsWith("-")) ?? ".";
    return isTempTarget(root, state) ? "write" : "irreversible";
  }
  if (program === "sed" || program === "perl") {
    // In-place editing: `sed -i`, `sed -Ei.bak`, `perl -pi -e`.
    return args.some((a) => /^-[a-zA-Z]*i/.test(a)) ? "write" : atLeast("read");
  }
  if (program === "awk") return atLeast("read");
  // Stopping a process (usually one the agent started) changes local state only.
  if (program === "kill" || program === "pkill" || program === "killall") return "write";
  if (
    program === "ssh" ||
    program === "scp" ||
    program === "sftp" ||
    program === "mail" ||
    program === "sendmail"
  )
    return "side_effect";
  if (program === "rsync") {
    if (has("--delete")) return "irreversible";
    return args.some((a) => /^[\w.-]+@?[\w.-]*:/.test(a)) ? "side_effect" : "write";
  }
  if (program === "docker") {
    if (["rm", "rmi", "prune"].includes(sub ?? "") || args.includes("prune")) return "irreversible";
    if (sub === "push") return "side_effect";
    if (["ps", "images", "logs", "inspect"].includes(sub ?? "")) return "read";
    return "unknown";
  }
  if (program === "kubectl") {
    if (sub === "delete") return "irreversible";
    if (["apply", "create", "patch", "scale", "rollout", "set"].includes(sub ?? ""))
      return "side_effect";
    if (["get", "describe", "logs"].includes(sub ?? "")) return "read";
    return "unknown";
  }
  if (program === "terraform") {
    if (sub === "destroy" || sub === "apply") return "irreversible";
    if (sub === "plan" || sub === "show" || sub === "validate") return "read";
    return "unknown";
  }
  if (program === "vercel" || program === "netlify" || program === "fly" || program === "flyctl") {
    if (has("--prod") || sub === "deploy") return "irreversible";
    return "unknown";
  }
  if (WRITE_PROGRAMS.has(program)) return "write";
  if (READ_PROGRAMS.has(program)) return atLeast("read");
  return atLeast("unknown");
}

function classifyGit(args: string[]): ActionClass {
  // Skip global options: `git -C dir status`.
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-"))
    i += args[i] === "-C" || args[i] === "-c" ? 2 : 1;
  const sub = args[i] ?? "";
  const rest = args.slice(i + 1);
  const has = (...flags: string[]) =>
    rest.some((a) => flags.includes(a) || flags.some((f) => f.endsWith("=") && a.startsWith(f)));
  switch (sub) {
    case "status":
    case "log":
    case "diff":
    case "show":
    case "blame":
    case "ls-files":
    case "rev-parse":
    case "describe":
    case "shortlog":
    case "reflog":
    case "grep":
    case "fetch":
      return "read";
    case "remote":
    case "config":
      return rest.length === 0 || has("-v", "--get", "--list", "-l", "get-url") ? "read" : "write";
    case "branch":
      if (has("-D", "--delete", "-d")) return "irreversible";
      return rest.length === 0 || has("-a", "-r", "--list", "-v", "-vv", "--show-current")
        ? "read"
        : "write";
    case "tag":
      if (has("-d", "--delete")) return "irreversible";
      return rest.length === 0 || has("-l", "--list") ? "read" : "write";
    case "push":
      if (
        has("--force", "-f", "--force-with-lease", "--delete", "-d", "--mirror") ||
        rest.some((a) => a.startsWith("+") || a.startsWith(":"))
      )
        return "irreversible";
      return "side_effect";
    case "reset":
      return has("--hard") ? "irreversible" : "write";
    case "clean":
      return has("-n", "--dry-run") ? "read" : "irreversible";
    case "checkout":
      return rest.includes("--") || rest.includes(".") ? "irreversible" : "write";
    case "restore":
      return has("--staged") && !has("--worktree", "-W") ? "write" : "irreversible";
    case "stash":
      return rest[0] === "drop" || rest[0] === "clear"
        ? "irreversible"
        : rest[0] === "list" || rest[0] === "show"
          ? "read"
          : "write";
    case "add":
    case "commit":
    case "switch":
    case "merge":
    case "rebase":
    case "cherry-pick":
    case "revert":
    case "mv":
    case "init":
    case "clone":
    case "pull":
    case "apply":
    case "am":
      return "write";
    case "rm":
      // `git rm --cached` only stops tracking the file.
      return has("--cached") ? "write" : "irreversible";
    default:
      return "unknown";
  }
}

function classifyGh(args: string[]): ActionClass {
  const [group = "", action = ""] = args.filter((a) => !a.startsWith("-"));
  if (group === "api") {
    const method = optionValue(args, "-X", "--method").toUpperCase();
    if (!method)
      // gh api defaults to GET, or POST when fields are passed.
      return args.some((a) => ["-f", "-F", "--field", "--raw-field", "--input"].includes(a))
        ? "side_effect"
        : "read";
    return method === "DELETE" ? "irreversible" : method === "GET" ? "read" : "side_effect";
  }
  if (["view", "list", "status", "diff", "checks"].includes(action)) return "read";
  if (action === "delete") return "irreversible";
  if (
    ["create", "comment", "merge", "close", "edit", "review", "reopen", "ready", "upload"].includes(
      action,
    )
  )
    return "side_effect";
  return "unknown";
}

/** Value of `-X POST`, `-XPOST`, `--request POST` or `--request=POST`; "" when absent. */
function optionValue(args: string[], short: string, long: string): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === short || a === long) return args[i + 1] ?? "";
    if (a.startsWith(`${long}=`)) return a.slice(long.length + 1);
    if (a.startsWith(short) && a.length > short.length) return a.slice(short.length);
  }
  return "";
}
