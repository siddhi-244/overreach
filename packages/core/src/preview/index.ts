import { SHELL_TOOL } from "../classify/shell.js";
import type { CodingHit } from "../guard/coding.js";
import { withoutShellProse } from "../rules/shell-intents.js";
import type { GuardVerdict } from "../guard/session.js";
import type { ApprovalCard } from "../schemas.js";

/**
 * Measured preview (F13 v1): what a destructive local command would touch, measured by read-only
 * probes before it runs. This module is the pure half: it reads a command into probe requests
 * (`planPreview`) and turns probe results into the card's effect (`previewEffect`) and the
 * decision (`lowerForPreview`). The probes themselves read the file system and git, so they live
 * with the Node code that runs the guard (the CLI's hook).
 */

/** A path operand as written: `~` expanded, relative to the segment's working directory. */
export interface PathArg {
  path: string;
  /** Has an unquoted `*`, `?` or `[` the shell would expand. */
  glob: boolean;
}

export type ProbeRequest =
  | { kind: "rm"; cwd: string; targets: PathArg[]; recursive: boolean; dirsOnly: boolean }
  | { kind: "find-delete"; cwd: string; args: string[] }
  | { kind: "mv"; cwd: string; sources: PathArg[]; dest: PathArg; noClobber: boolean }
  | { kind: "git-reset"; cwd: string; ref?: string }
  | { kind: "git-discard"; cwd: string; source?: string; paths: string[] }
  | { kind: "git-clean"; cwd: string; flags: string[]; paths: string[]; ignored: boolean }
  | { kind: "git-stash-drop"; cwd: string; ref?: string; clear: boolean }
  | { kind: "git-branch-delete"; cwd: string; branches: string[] }
  | {
      kind: "git-push-force";
      cwd: string;
      remote?: string;
      refspecs: string[];
      /** `--force-with-lease`: git refuses the push unless the remote is where it expects. */
      lease: boolean;
      /** `--force-with-lease=<ref>:<expect>`: the commit each ref must be at. */
      expect: Array<{ ref: string; commit: string }>;
    };

export interface PlannedProbe {
  /** The command segment, as written (for the card when it can't be measured). */
  segment: string;
  probe: ProbeRequest;
  /** An earlier segment of the same command changes things first: the numbers are as of now. */
  afterEffects: boolean;
  /**
   * An earlier segment that isn't itself a planned probe changes things first (`git stash &&
   * git stash drop`): what a snapshot taken now would save isn't what this segment destroys.
   */
  afterOther: boolean;
}

export interface PreviewPlan {
  probes: PlannedProbe[];
  /** Destructive segments no probe can measure (a `$VAR` target, an unknown `cd`). */
  unmeasured: string[];
}

/** Files a probe counted, by what git could do about losing them. */
export interface FileTally {
  files: number;
  bytes: number;
  /** Stopped at the file or time budget: the counts are a lower bound. */
  truncated: boolean;
  /** Tracked and unchanged: git can restore them. */
  clean: number;
  /** Tracked with uncommitted changes (staged or not). */
  modified: number;
  untracked: number;
  ignored: number;
  /** Not in any git work tree. */
  outside: number;
}

export type ProbeResult =
  | ({ kind: "rm" | "find-delete" | "git-clean"; missing: string[] } & FileTally)
  | {
      kind: "mv";
      overwrites: Array<{ path: string; bytes: number; state: FileState }>;
    }
  | {
      kind: "git-reset";
      changed: number;
      added: number;
      removed: number;
      untracked: number;
      /** Commits the branch moves off that no other branch or remote has. */
      commitsLeft: number;
      ref?: string;
    }
  | { kind: "git-discard"; changed: number; added: number; removed: number }
  | {
      kind: "git-stash-drop";
      clear: boolean;
      stashes: Array<{ ref: string; subject: string; files: number }>;
    }
  | {
      kind: "git-branch-delete";
      branches: Array<{ name: string; exists: boolean; unique: number }>;
    }
  | {
      kind: "git-push-force";
      pushes: Array<{
        remote: string;
        branch: string;
        /** What's on the remote is known: its tracking ref was fetched, or a lease names it. */
        known: boolean;
        /** Commits on the remote branch that the pushed commit doesn't contain. */
        lost: number;
        /**
         * `--force-with-lease`: the push happens only if the remote is at `expect` (or, without
         * one, where it was at the last fetch), so `lost` is exact rather than as of a fetch.
         */
        lease: boolean;
        expect?: string;
      }>;
    };

export type FileState = "clean" | "modified" | "untracked" | "ignored" | "outside";

/** A probe's outcome: its result, or why it couldn't measure. */
export type ProbeOutcome = { ok: true; result: ProbeResult } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Reading a command into probes

interface Word {
  text: string;
  /** An unquoted glob character. */
  glob: boolean;
  /** Unquoted `$`, backtick or `$(…)`: the value isn't known until the shell runs. */
  dynamic: boolean;
}

const WRAPPERS = new Set(["sudo", "time", "command", "exec", "nohup", "env"]);

/** Commands that change nothing a later probe would measure. */
const READ_ONLY = new Set([
  "cd",
  "pushd",
  "popd",
  "pwd",
  "echo",
  "printf",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "test",
  "[",
  "true",
  "false",
  "which",
  "type",
  "stat",
  "du",
  "df",
  "file",
  "date",
  "whoami",
  "sleep",
  "grep",
  "rg",
  "tree",
]);
const GIT_READ_ONLY = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "remote",
  "ls-files",
  "blame",
  "describe",
  "shortlog",
  "reflog",
]);

/** `find` options that only select or print: anything else (`-exec`, `-fprint`) isn't run. */
const FIND_SAFE = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-regex",
  "-iregex",
  "-type",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-newer",
  "-size",
  "-empty",
  "-maxdepth",
  "-mindepth",
  "-depth",
  "-prune",
  "-not",
  "!",
  "-o",
  "-or",
  "-a",
  "-and",
  "(",
  ")",
  "-print",
  "-print0",
  "-delete",
  "-xdev",
  "-mount",
  "-follow",
  "-L",
  "-P",
  "-H",
  "-perm",
  "-user",
  "-group",
  "-links",
  "-readable",
  "-writable",
  "-nouser",
  "-nogroup",
]);

/**
 * The probes that would measure a call. Only shell commands are planned; other tools have nothing
 * local to measure. Pure: paths are resolved against `cwd` as text, nothing is read.
 */
export function planPreview(
  name: string,
  args: Record<string, unknown>,
  where: { cwd?: string; home?: string },
): PreviewPlan {
  const plan: PreviewPlan = { probes: [], unmeasured: [] };
  if (!SHELL_TOOL.test(name) || typeof args.command !== "string") return plan;
  let cwd = where.cwd;
  let afterEffects = false;
  let afterOther = false;
  for (const raw of segments(withoutShellProse(args.command))) {
    let words = raw;
    while (words.length > 0 && (WRAPPERS.has(words[0]!.text) || /^\w+=/.test(words[0]!.text)))
      words = words.slice(1);
    if (words.length === 0) continue;
    const segment = words.map((w) => w.text).join(" ");
    const prog = words[0]!.text.replace(/^.*\//, "");
    const rest = words.slice(1);
    if (prog === "cd" || prog === "pushd") {
      const to = rest.find((w) => !w.text.startsWith("-"));
      cwd = !to ? where.home : to.dynamic || to.text === "-" ? undefined : resolve(cwd, to, where);
      continue;
    }
    if (prog === "popd") {
      cwd = undefined;
      continue;
    }
    const planned = planSegment(prog, rest, cwd, where);
    if (planned === "unmeasured") {
      plan.unmeasured.push(segment);
      afterEffects = true;
      afterOther = true;
    } else if (planned) {
      plan.probes.push({ segment, probe: planned, afterEffects, afterOther });
      afterEffects = true;
    } else if (raw.writes || !readOnly(prog, rest)) {
      afterEffects = true;
      afterOther = true;
    }
  }
  return plan;
}

function readOnly(prog: string, rest: Word[]): boolean {
  if (READ_ONLY.has(prog)) return true;
  if (prog !== "git") return false;
  const { sub, args } = gitSub(rest);
  if (sub === "stash") return args[0]?.text === "list" || args[0]?.text === "show";
  if (sub === "branch")
    return args.every((w) => !/^-(d|D|m|M|c|C|f)$|^--(delete|move|force)/.test(w.text));
  return !!sub && GIT_READ_ONLY.has(sub);
}

function gitSub(rest: Word[]): { sub?: string; args: Word[]; dir?: Word } {
  let i = 0;
  let dir: Word | undefined;
  while (i < rest.length && rest[i]!.text.startsWith("-")) {
    if (rest[i]!.text === "-C") dir = rest[i + 1];
    i += /^-(C|c)$/.test(rest[i]!.text) ? 2 : 1;
  }
  return {
    ...(rest[i] ? { sub: rest[i]!.text } : {}),
    args: rest.slice(i + 1),
    ...(dir ? { dir } : {}),
  };
}

/** A probe for one segment, "unmeasured" when it's destructive but can't be measured, or undefined. */
function planSegment(
  prog: string,
  rest: Word[],
  cwd: string | undefined,
  where: { home?: string },
): ProbeRequest | "unmeasured" | undefined {
  const flags = rest.filter((w) => w.text.startsWith("-") && w.text !== "-");
  const operands = rest.filter((w) => !w.text.startsWith("-") || w.text === "-");
  if (prog === "rm" || prog === "rmdir") {
    if (operands.length === 0) return undefined;
    const targets = paths(cwd, operands, where);
    if (!cwd || !targets) return "unmeasured";
    const recursive =
      prog === "rm" && flags.some((f) => /^-[^-]*[rR]/.test(f.text) || f.text === "--recursive");
    return {
      kind: "rm",
      cwd,
      targets,
      recursive,
      dirsOnly: prog === "rmdir",
    };
  }
  if (prog === "mv") {
    if (operands.length < 2 || flags.some((f) => /^-[^-]*t|^--target-directory/.test(f.text)))
      return operands.length < 2 ? undefined : "unmeasured";
    const abs = paths(cwd, operands, where);
    if (!cwd || !abs || abs.at(-1)!.glob) return "unmeasured";
    return {
      kind: "mv",
      cwd,
      sources: abs.slice(0, -1),
      dest: abs.at(-1)!,
      noClobber: flags.some((f) => /^-[^-]*n/.test(f.text) || f.text === "--no-clobber"),
    };
  }
  if (prog === "find") {
    if (!rest.some((w) => w.text === "-delete")) return undefined;
    // An unquoted pattern (`-name *.log`) is expanded by the shell before find sees it.
    if (!cwd || rest.some((w) => w.dynamic || w.glob)) return "unmeasured";
    // Start paths, then expressions whose options are all selecting or printing ones.
    let i = 0;
    while (i < rest.length && !rest[i]!.text.startsWith("-") && !"!()".includes(rest[i]!.text)) i++;
    for (let j = i; j < rest.length; j++) {
      const t = rest[j]!.text;
      if (!t.startsWith("-") && !"!()".includes(t)) continue; // an option's value
      if (!FIND_SAFE.has(t)) return "unmeasured";
    }
    return { kind: "find-delete", cwd, args: rest.map((w) => w.text) };
  }
  if (prog !== "git") return undefined;
  const { sub, args, dir } = gitSub(rest);
  if (dir?.dynamic) return destructiveGit(sub, args) ? "unmeasured" : undefined;
  const gcwd = dir ? resolve(cwd, dir, where) : cwd;
  const gflags = args.filter((w) => w.text.startsWith("-")).map((w) => w.text);
  const gops = args.filter((w) => !w.text.startsWith("-"));
  const probe = gitProbe(sub, args, gflags, gops, gcwd ?? "");
  if (!probe) return undefined;
  if (!gcwd || args.some((w) => w.dynamic)) return "unmeasured";
  return probe;
}

function destructiveGit(sub: string | undefined, args: Word[]): boolean {
  return !!gitProbe(
    sub,
    args,
    args.filter((w) => w.text.startsWith("-")).map((w) => w.text),
    args.filter((w) => !w.text.startsWith("-")),
    "",
  );
}

function gitProbe(
  sub: string | undefined,
  args: Word[],
  gflags: string[],
  gops: Word[],
  cwd: string,
): ProbeRequest | undefined {
  switch (sub) {
    case "push": {
      const refs = gops.slice(1).map((w) => w.text);
      const leases = gflags.filter((f) => /^--force-with-lease/.test(f));
      const lease = leases.length > 0;
      const expect = leases.flatMap((f) => {
        const m = /^--force-with-lease=([^:]+):(.+)$/.exec(f);
        return m ? [{ ref: m[1]!.replace(/^refs\/heads\//, ""), commit: m[2]! }] : [];
      });
      const force =
        lease ||
        gflags.some((f) => /^(--force|--force-if-includes|-\w*f\w*)$/.test(f)) ||
        refs.some((r) => r.startsWith("+"));
      if (
        !force ||
        gflags.some((f) => f === "--mirror" || f === "--all" || f === "--delete" || f === "-d")
      )
        return undefined;
      return {
        kind: "git-push-force",
        cwd,
        ...(gops[0] ? { remote: gops[0].text } : {}),
        refspecs: refs,
        lease,
        expect,
      };
    }
    case "reset":
      return gflags.includes("--hard")
        ? { kind: "git-reset", cwd, ...(gops[0] ? { ref: gops[0].text } : {}) }
        : undefined;
    case "checkout": {
      const dash = args.findIndex((w) => w.text === "--");
      if (dash < 0 && !gops.some((w) => w.text === ".")) return undefined;
      const before = (dash < 0 ? [] : args.slice(0, dash)).filter((w) => !w.text.startsWith("-"));
      const paths = (dash < 0 ? gops : args.slice(dash + 1)).map((w) => w.text);
      return {
        kind: "git-discard",
        cwd,
        ...(before[0] ? { source: before[0].text } : {}),
        paths: paths.filter((p) => !p.startsWith("-")),
      };
    }
    case "restore": {
      if (gflags.includes("--staged") && !gflags.includes("--worktree")) return undefined;
      // `--source X` / `-s X` take the next word.
      const at = args.findIndex((w) => w.text === "--source" || w.text === "-s");
      const paths = args
        .filter((w, i) => !w.text.startsWith("-") && w.text !== "--" && !(at >= 0 && i === at + 1))
        .map((w) => w.text);
      if (paths.length === 0) return undefined;
      const source =
        (at >= 0 ? args[at + 1]?.text : undefined) ??
        gflags.map((f) => /^(?:--source=|-s)(.+)$/.exec(f)?.[1]).find(Boolean);
      return {
        kind: "git-discard",
        cwd,
        ...(source ? { source } : gflags.includes("--staged") ? { source: "HEAD" } : {}),
        paths,
      };
    }
    case "clean": {
      if (
        !gflags.some((f) => /^(-\w*f|--force)/.test(f)) ||
        gflags.some((f) => /^-\w*[ni]|^--dry-run|^--interactive/.test(f))
      )
        return undefined;
      const keep = gflags
        .map((f) => (f.startsWith("--") ? (f === "--force" ? "" : f) : f.replace(/f/g, "")))
        .filter((f) => f && f !== "-");
      const dash = args.findIndex((w) => w.text === "--");
      const paths = (dash < 0 ? gops : args.slice(dash + 1)).map((w) => w.text);
      return {
        kind: "git-clean",
        cwd,
        flags: keep,
        paths,
        ignored: gflags.some((f) => /^-\w*[xX]/.test(f)),
      };
    }
    case "stash":
      if (gops[0]?.text === "clear") return { kind: "git-stash-drop", cwd, clear: true };
      if (gops[0]?.text === "drop")
        return {
          kind: "git-stash-drop",
          cwd,
          clear: false,
          ...(gops[1] ? { ref: gops[1].text } : {}),
        };
      return undefined;
    case "branch": {
      const force =
        gflags.includes("-D") ||
        ((gflags.includes("-d") || gflags.includes("--delete")) &&
          (gflags.includes("-f") || gflags.includes("--force")));
      if (!force || gops.length === 0) return undefined;
      return { kind: "git-branch-delete", cwd, branches: gops.map((w) => w.text) };
    }
    default:
      return undefined;
  }
}

/** Operands as paths, or undefined when one can't be resolved without running the shell. */
function paths(
  cwd: string | undefined,
  ws: Word[],
  where: { home?: string },
): PathArg[] | undefined {
  const out: PathArg[] = [];
  for (const w of ws) {
    const path = w.dynamic ? undefined : resolve(cwd, w, where);
    if (!path) return undefined;
    out.push({ path, glob: w.glob });
  }
  return out;
}

function resolve(cwd: string | undefined, w: Word, where: { home?: string }): string | undefined {
  let p = w.text;
  if (p === "~" || p.startsWith("~/")) {
    if (!where.home) return undefined;
    p = where.home + p.slice(1);
  }
  if (!p.startsWith("/")) {
    if (!cwd) return undefined;
    p = `${cwd.replace(/\/+$/, "")}/${p}`;
  }
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

/** Words per segment, with what the shell would still expand in each. */
/** A segment's words, and whether it writes a file through a redirection (`echo x >> notes`). */
type Segment = Word[] & { writes?: boolean };

function segments(command: string): Segment[] {
  const out: Segment[] = [];
  let words: Segment = [];
  let word: Word = { text: "", glob: false, dynamic: false };
  let inWord = false;
  let quote: string | undefined;
  const endWord = () => {
    if (inWord) words.push(word);
    word = { text: "", glob: false, dynamic: false };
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
      else if (quote === '"' && (c === "$" || c === "`")) {
        word.dynamic = true;
        word.text += c;
      } else if (c === "\\" && quote === '"' && i + 1 < command.length) word.text += command[++i];
      else word.text += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === "\\" && command[i + 1] === "\n") i++;
    else if (c === "\\" && i + 1 < command.length) {
      word.text += command[++i];
      inWord = true;
    } else if (c === ">" || c === "<" || (c === "&" && command[i + 1] === ">")) {
      // A redirection (`2>&1`, `> out.log`, `&>/dev/null`, `<<<"text"`) isn't an operand: drop
      // it, its target, and the file-descriptor number before it.
      if (/^\d+$/.test(word.text) && !word.glob && !word.dynamic) {
        word = { text: "", glob: false, dynamic: false };
        inWord = false;
      } else endWord();
      let op = c;
      while (i + 1 < command.length && /[<>&|]/.test(command[i + 1]!)) op += command[++i];
      while (i + 1 < command.length && /[ \t]/.test(command[i + 1]!)) i++;
      let q: string | undefined;
      let target = "";
      while (i + 1 < command.length) {
        const n = command[i + 1]!;
        if (q) {
          if (n === q) q = undefined;
          else target += n;
        } else if (n === "'" || n === '"') q = n;
        else if (/[\s;|&()]/.test(n)) break;
        else target += n;
        i++;
      }
      // Output to a file (not `/dev/null`, not `>&2`) changes something.
      if (op.includes(">") && !op.endsWith("&") && target !== "/dev/null" && !/^&?\d$/.test(target))
        words.writes = true;
    } else if (c === "&" || c === "|" || c === ";" || c === "\n" || c === "(" || c === ")") {
      // `$(…)` is a substitution inside the word, not a subshell.
      if (c === "(" && word.text.endsWith("$")) {
        word.dynamic = true;
        word.text += c;
        continue;
      }
      endSegment();
    } else if (c === " " || c === "\t") endWord();
    else {
      if (c === "*" || c === "?" || c === "[") word.glob = true;
      // Variables, substitutions and brace expansion (`{a,b}`) aren't known until the shell runs.
      if (c === "$" || c === "`" || c === "{") word.dynamic = true;
      word.text += c;
      inWord = true;
    }
  }
  endSegment();
  return out;
}

// ---------------------------------------------------------------------------
// Results → the card's effect

/**
 * What a set of probe outcomes says, for the card. When something is at stake, segments that
 * measured nothing are left out; when every one measured nothing, that is said once.
 */
export function previewEffect(
  plan: PreviewPlan,
  outcomes: readonly ProbeOutcome[],
): ApprovalCard["effect"] | undefined {
  if (plan.probes.length === 0) return undefined;
  const parts: Array<{ text: string; zero: boolean }> = [];
  let measured = 0;
  let estimated = plan.unmeasured.length > 0;
  let after = false;
  let affected = 0;
  plan.probes.forEach((p, i) => {
    const o = outcomes[i];
    if (!o || !o.ok) {
      parts.push({
        text: `${code(clip(p.segment, 60))} not previewed${o && !o.ok ? ` (${o.error})` : ""}`,
        zero: false,
      });
      estimated = true;
      return;
    }
    measured++;
    const d = describeResult(o.result);
    affected += d.affected;
    if (d.estimated || p.afterEffects) estimated = true;
    if (p.afterEffects) after = true;
    parts.push({ text: d.text, zero: d.affected === 0 });
  });
  for (const s of plan.unmeasured)
    parts.push({ text: `${code(clip(s, 60))} not previewed`, zero: false });
  if (measured === 0) return undefined;
  const shown = parts.some((p) => !p.zero) ? parts.filter((p) => !p.zero) : parts;
  const text = [...new Set(shown.map((p) => p.text))].join("; ");
  return {
    kind: estimated ? "estimated" : "measured",
    text: upper(text) + (after ? " (measured now; earlier commands in this line run first)" : ""),
    affected,
  };
}

/** One result in words, how much it affects, and whether git could restore all of it. */
export function describeResult(r: ProbeResult): {
  text: string;
  affected: number;
  restorable: boolean;
  estimated: boolean;
} {
  switch (r.kind) {
    case "rm":
    case "find-delete":
    case "git-clean": {
      if (r.files === 0 && !r.truncated) {
        const none =
          r.kind === "git-clean"
            ? "nothing to clean"
            : r.missing.length > 0 && r.kind === "rm"
              ? `nothing to delete: ${list(r.missing.map(code))} ${r.missing.length === 1 ? "doesn't" : "don't"} exist`
              : "nothing to delete";
        return { text: none, affected: 0, restorable: true, estimated: false };
      }
      const what =
        r.kind === "git-clean" ? `${r.ignored > 0 ? "untracked or ignored" : "untracked"} ` : "";
      const head = `would delete ${r.truncated ? "at least " : ""}${count(r.files, `${what}file`)} (${bytes(r.bytes)})`;
      const restorable = !r.truncated && r.clean === r.files;
      const tail =
        r.kind === "git-clean"
          ? ""
          : restorable
            ? `; all are committed and unchanged, so git can restore them`
            : r.outside === r.files
              ? "; none are in a git repository"
              : "; " +
                [
                  r.modified > 0
                    ? `${r.modified} ${r.modified === 1 ? "has" : "have"} uncommitted changes`
                    : "",
                  r.untracked > 0
                    ? `${r.untracked} ${r.untracked === 1 ? "is" : "are"} untracked`
                    : "",
                  r.ignored > 0
                    ? `${r.ignored} ${r.ignored === 1 ? "is" : "are"} ignored by git`
                    : "",
                  r.outside > 0
                    ? `${r.outside} ${r.outside === 1 ? "isn't" : "aren't"} in a git repository`
                    : "",
                  r.clean > 0 ? `${r.clean} git can restore` : "",
                ]
                  .filter(Boolean)
                  .join(", ");
      return { text: head + tail, affected: r.files, restorable, estimated: r.truncated };
    }
    case "mv": {
      if (r.overwrites.length === 0)
        return { text: "overwrites nothing", affected: 0, restorable: true, estimated: false };
      const shown = r.overwrites
        .slice(0, 2)
        .map((o) => `${code(o.path)} (${bytes(o.bytes)}, ${STATE[o.state]})`);
      const more = r.overwrites.length > 2 ? ` and ${r.overwrites.length - 2} more` : "";
      return {
        text: `would overwrite ${shown.join(" and ")}${more}`,
        affected: r.overwrites.length,
        restorable: r.overwrites.every((o) => o.state === "clean"),
        estimated: false,
      };
    }
    case "git-reset": {
      const moves =
        r.commitsLeft > 0
          ? `leave ${count(r.commitsLeft, "commit")} on no branch (only git's reflog keeps ${r.commitsLeft === 1 ? "it" : "them"}, for a while)`
          : "";
      if (r.changed === 0 && !moves)
        return {
          text: `nothing to discard: no uncommitted changes${r.ref ? `, and ${code(r.ref)} is the current commit` : ""}`,
          affected: 0,
          restorable: true,
          estimated: false,
        };
      const parts = [
        r.changed > 0
          ? `discard changes in ${count(r.changed, "file")}${lines(r.added, r.removed)}`
          : "",
        moves,
        r.untracked > 0 ? `keep ${count(r.untracked, "untracked file")}` : "",
      ].filter(Boolean);
      return {
        text: `would ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}`,
        affected: r.changed + r.commitsLeft,
        restorable: false,
        estimated: false,
      };
    }
    case "git-discard":
      return r.changed === 0
        ? {
            text: "nothing to discard: no uncommitted changes there",
            affected: 0,
            restorable: true,
            estimated: false,
          }
        : {
            text: `would discard changes in ${count(r.changed, "file")}${lines(r.added, r.removed)}`,
            affected: r.changed,
            restorable: false,
            estimated: false,
          };
    case "git-stash-drop": {
      if (r.stashes.length === 0)
        return {
          text: "nothing to drop: there's no such stash",
          affected: 0,
          restorable: true,
          estimated: false,
        };
      const s = r.stashes[0]!;
      const text = r.clear
        ? `would drop ${r.stashes.length === 1 ? "the only stash" : `all ${r.stashes.length} stashes`}${r.stashes.length === 1 ? ` (${code(s.subject)}, ${count(s.files, "file")})` : ""}`
        : `would drop ${s.ref} (${code(clip(s.subject, 60))}): ${count(s.files, "file")}`;
      return { text, affected: r.stashes.length, restorable: false, estimated: false };
    }
    case "git-branch-delete": {
      const gone = r.branches.filter((b) => b.exists);
      const unique = gone.reduce((n, b) => n + b.unique, 0);
      if (gone.length === 0)
        return {
          text: "nothing to delete: no such branch",
          affected: 0,
          restorable: true,
          estimated: false,
        };
      const names = list(gone.map((b) => code(b.name)));
      return unique === 0
        ? {
            text: `would delete ${names}; every commit on ${gone.length === 1 ? "it" : "them"} is on another branch too`,
            affected: 0,
            restorable: true,
            estimated: false,
          }
        : {
            text: `would delete ${names}; ${unique.toLocaleString("en-US")} of ${gone.length === 1 ? "its" : "their"} commits ${unique === 1 ? "is" : "are"} on no other branch`,
            affected: unique,
            restorable: false,
            estimated: false,
          };
    }
    case "git-push-force": {
      const parts = r.pushes.map((p) => {
        const ref = code(`${p.remote}/${p.branch}`);
        if (!p.known)
          return `would replace ${ref}, which hasn't been fetched here, so what it holds isn't known`;
        const lost =
          p.lost === 0
            ? "it has no commits yours lacks"
            : `${count(p.lost, "commit")} there ${p.lost === 1 ? "isn't" : "aren't"} in yours`;
        if (!p.lease) return `would replace ${ref}; as of your last fetch ${lost}`;
        const when = p.expect
          ? `only if it's at ${code(p.expect)}`
          : "only if it hasn't moved since your last fetch";
        return `would replace ${ref} ${when} (--force-with-lease), and then ${lost}`;
      });
      return {
        text: parts.join("; ") || "would replace a remote branch",
        affected: r.pushes.reduce((n, p) => n + (p.known ? p.lost : 1), 0),
        restorable: false,
        // Without a lease the remote is known only as of the last fetch: someone may have pushed.
        estimated: r.pushes.some((p) => !p.known || !p.lease),
      };
    }
  }
}

/**
 * The decision once the effect is measured (decision F): a coding-check ask (CC002 history and
 * discard, CC003 deletes outside the project) whose every destructive segment measured nothing to
 * lose, or only files git can restore, becomes allow. Anything else is unchanged: other rules,
 * force-pushes (the remote's state is only known as of the last fetch), estimates, failed probes.
 */
export function lowerForPreview(
  decision: {
    decision: GuardVerdict;
    findings: ReadonlyArray<{ ruleId: string; verdict: GuardVerdict }>;
  },
  hits: readonly CodingHit[],
  plan: PreviewPlan,
  outcomes: readonly ProbeOutcome[],
): GuardVerdict {
  if (decision.decision !== "confirm") return decision.decision;
  const decisive = decision.findings.filter((f) => f.verdict === "confirm");
  if (decisive.length === 0 || decisive.some((f) => f.ruleId !== "CC002" && f.ruleId !== "CC003"))
    return decision.decision;
  if (plan.unmeasured.length > 0 || plan.probes.length === 0) return decision.decision;
  // Every destructive segment the checks found has a probe of its kind.
  const removals = plan.probes.filter((p) => p.probe.kind === "rm").length;
  const gitOnes = plan.probes.filter((p) =>
    /^git-(reset|discard|clean)$/.test(p.probe.kind),
  ).length;
  const cc3 = hits.filter((h) => h.id === "CC003").length;
  const cc2 = hits.filter((h) => h.id === "CC002").length;
  if (plan.probes.some((p) => p.probe.kind === "git-push-force")) return decision.decision;
  if (removals < cc3 || gitOnes < cc2) return decision.decision;
  for (let i = 0; i < plan.probes.length; i++) {
    const o = outcomes[i];
    if (!o?.ok || plan.probes[i]!.afterEffects) return decision.decision;
    const d = describeResult(o.result);
    if (d.estimated) return decision.decision;
    if (d.affected > 0 && !(d.restorable && o.result.kind === "rm")) return decision.decision;
  }
  return "allow";
}

const STATE: Record<FileState, string> = {
  clean: "committed, git can restore it",
  modified: "has uncommitted changes",
  untracked: "untracked",
  ignored: "ignored by git",
  outside: "not in a git repository",
};

function count(n: number, noun: string): string {
  return `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
}

function lines(added: number, removed: number): string {
  return added + removed > 0 ? ` (+${added} −${removed})` : "";
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[u]}`;
}

function list(items: string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, 2).join(", ")} and ${items.length - 2} more`;
}

function code(s: string): string {
  return `\`${s.replace(/`/g, "'")}\``;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function upper(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
