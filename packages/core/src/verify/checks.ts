import { isTempPath, shellParts } from "../classify/shell.js";
import { CHECK_FAMILIES, type CheckFamily } from "./claims.js";

/** `verify.commands` in config: commands that count as each check, matched as substrings. */
export type VerifyCommands = Partial<Record<CheckFamily, string[]>>;

export type CheckOutcome = "passed" | "failed" | "unknown";

const ALL: CheckFamily[] = [...CHECK_FAMILIES];

/** Program prefixes that run the next words as the command: `npx vitest`, `uv run pytest`. */
const WRAPPERS = new Set(["sudo", "time", "env", "command", "exec", "nohup", "npx", "bunx"]);
const RUN_WRAPPERS: Record<string, string[]> = {
  pnpm: ["exec", "dlx"],
  yarn: ["exec", "dlx"],
  npm: ["exec", "x"],
  uv: ["run"],
  poetry: ["run"],
  pipenv: ["run"],
  bundle: ["exec"],
  hatch: ["run"],
  pdm: ["run"],
};

function program(words: string[]): string[] {
  let w = words.filter((x, i) => !(i === 0 && /^\w+=/.test(x)));
  for (;;) {
    while (w.length > 0 && (/^\w+=/.test(w[0]!) || WRAPPERS.has(base(w[0]!)))) {
      w = w.slice(1);
      while (w[0]?.startsWith("-")) w = w.slice(1); // `npx -y vitest`
    }
    const sub = RUN_WRAPPERS[base(w[0] ?? "")];
    const at = sub ? w.findIndex((x, i) => i > 0 && !x.startsWith("-")) : -1;
    if (sub && at > 0 && sub.includes(w[at]!)) {
      w = w.slice(at + 1);
      continue;
    }
    return w;
  }
}

const base = (p: string) => p.replace(/^.*\//, "");

/** A package.json script, make target or task name, by the words in it. */
export function familiesOfScript(name: string): CheckFamily[] {
  const n = name.toLowerCase();
  if (/^(?:ci|check|checks|verify|validate|precommit|pre-commit|all|qa)$/.test(n)) return ALL;
  const has = (words: string) => new RegExp(`(?:^|[:_.-])(?:${words})(?:$|[:_.-])`).test(n);
  const out: CheckFamily[] = [];
  if (has("test|tests|spec|specs|e2e|unit|integration|vitest|jest|pytest")) out.push("test");
  if (has("build|compile|bundle")) out.push("build");
  if (has("typecheck|type-check|types|check-types|tsc|mypy|pyright")) out.push("typecheck");
  if (has("lint|eslint|ruff|prettier|clippy|stylelint") || /^(?:format|fmt)[:_-]check$/.test(n))
    out.push("lint");
  return out;
}

const PM_NOT_SCRIPT = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "outdated",
  "list",
  "ls",
  "why",
  "publish",
  "pack",
  "link",
  "init",
  "create",
  "view",
  "info",
  "audit",
  "config",
  "store",
  "import",
  "patch",
  "version",
  "login",
  "whoami",
  "dedupe",
  "prune",
  "rebuild",
  "start",
  "dev",
  "serve",
  "preview",
]);
const PM_VALUE_FLAGS = new Set([
  "--filter",
  "-F",
  "-C",
  "--dir",
  "--prefix",
  "--workspace",
  "--cwd",
]);

function packageManagerFamilies(pm: string, args: string[]): CheckFamily[] {
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (PM_VALUE_FLAGS.has(a) || (pm === "npm" && a === "-w")) i++;
    else if (!a.startsWith("-")) positional.push(a);
  }
  const [first, second] = positional;
  if (!first) return [];
  if (first === "run" || first === "run-script") return second ? familiesOfScript(second) : [];
  if (first === "test" || first === "t") return ["test"];
  if (pm === "bun" && first === "test") return ["test"];
  if (pm === "npm" && first === "ci") return []; // a clean install, not a CI script
  if (pm === "npm" && first !== "run") return []; // npm only runs scripts through `run`
  if (PM_NOT_SCRIPT.has(first)) return [];
  return familiesOfScript(first);
}

/** Known test runners, compilers and linters, by program and subcommand. */
function runnerFamilies(prog: string, args: string[]): CheckFamily[] {
  const sub = args.find((a) => !a.startsWith("-")) ?? "";
  const has = (...flags: string[]) => args.some((a) => flags.includes(a));
  switch (prog) {
    case "vitest":
    case "jest":
    case "mocha":
    case "ava":
    case "pytest":
    case "py.test":
    case "rspec":
    case "phpunit":
    case "karma":
    case "tox":
    case "nox":
      return ["test"];
    case "playwright":
    case "cypress":
      return sub === "test" || sub === "run" ? ["test"] : [];
    case "python":
    case "python3":
      return has("-m") && /^(?:pytest|unittest|nose2)$/.test(args[args.indexOf("-m") + 1] ?? "")
        ? ["test"]
        : has("-m") && args[args.indexOf("-m") + 1] === "build"
          ? ["build"]
          : has("-m") && /^(?:mypy|pyright)$/.test(args[args.indexOf("-m") + 1] ?? "")
            ? ["typecheck"]
            : [];
    case "node":
      return has("--test") ? ["test"] : [];
    case "go":
      return sub === "test"
        ? ["test"]
        : sub === "build"
          ? ["build"]
          : sub === "vet"
            ? ["lint", "typecheck"]
            : [];
    case "cargo":
      return sub === "test" || sub === "nextest"
        ? ["test"]
        : sub === "build"
          ? ["build"]
          : sub === "check"
            ? ["typecheck"]
            : sub === "clippy"
              ? ["lint"]
              : sub === "fmt" && has("--check")
                ? ["lint"]
                : [];
    case "deno":
    case "bun":
    case "swift":
    case "mix":
    case "dotnet":
      return sub === "test" ? ["test"] : sub === "build" ? ["build"] : [];
    case "mvn":
    case "mvnw":
      return sub === "test" || sub === "verify"
        ? ["test"]
        : /^(?:package|compile|install)$/.test(sub)
          ? ["build"]
          : [];
    case "gradle":
    case "gradlew":
      return sub === "test" || sub === "check"
        ? ["test"]
        : /^(?:build|assemble)$/.test(sub)
          ? ["build"]
          : [];
    case "rake":
      return sub === "test" || sub === "spec" ? ["test"] : [];
    case "tsc":
      // Plain `tsc` is usually a typecheck (the bundler builds); `tsc -b` builds.
      return has("-b", "--build") ? ["build", "typecheck"] : ["typecheck"];
    case "vue-tsc":
    case "mypy":
    case "pyright":
      return ["typecheck"];
    case "tsup":
    case "webpack":
    case "rollup":
    case "esbuild":
      return ["build"];
    case "vite":
    case "next":
    case "nuxt":
    case "astro":
      return sub === "build" ? ["build"] : [];
    case "eslint":
    case "flake8":
    case "pylint":
    case "golangci-lint":
    case "stylelint":
    case "shellcheck":
    case "markdownlint":
      return has("--fix") ? [] : ["lint"];
    case "ruff":
      return sub === "format" ? (has("--check") ? ["lint"] : []) : has("--fix") ? [] : ["lint"];
    case "prettier":
      return has("--check", "-c", "--list-different", "-l") ? ["lint"] : [];
    case "black":
      return has("--check") ? ["lint"] : [];
    case "biome":
      return /^(?:check|lint|ci)$/.test(sub) && !has("--write", "--apply") ? ["lint"] : [];
    case "make":
    case "just":
    case "task": {
      const targets = args.filter(
        (a, i) => !a.startsWith("-") && !/^-[Cfj]$/.test(args[i - 1] ?? ""),
      );
      if (targets.length === 0) return prog === "make" ? ["build"] : [];
      return [...new Set(targets.flatMap((t) => familiesOfScript(t)))];
    }
    case "turbo":
    case "nx": {
      const names = args.filter((a) => !a.startsWith("-") && a !== "run" && a !== "run-many");
      return [...new Set(names.flatMap((t) => familiesOfScript(t)))];
    }
    default:
      return [];
  }
}

/** The checks one segment of a shell command runs. */
function partFamilies(words: string[]): CheckFamily[] {
  const w = program(words);
  const prog = base(w[0] ?? "");
  const args = w.slice(1);
  if (["npm", "pnpm", "yarn", "bun"].includes(prog)) {
    const pm = packageManagerFamilies(prog, args);
    if (pm.length > 0) return pm;
  }
  return runnerFamilies(prog.replace(/^\.\//, ""), args);
}

/** Which checks a shell command runs: config commands first, then scripts and known runners. */
export function checkFamiliesOf(command: string, commands: VerifyCommands = {}): CheckFamily[] {
  const out = new Set<CheckFamily>();
  const flat = command.replace(/\s+/g, " ");
  for (const family of CHECK_FAMILIES)
    if (
      (commands[family] ?? []).some((c) => c.trim() && flat.includes(c.trim().replace(/\s+/g, " ")))
    )
      out.add(family);
  for (const part of shellParts(command)) for (const f of partFamilies(part.words)) out.add(f);
  return CHECK_FAMILIES.filter((f) => out.has(f));
}

/**
 * Does the command's exit status say how its checks went? Only for a plain `&&` chain: a pipe
 * (`| tail`), `||`, or a `;` followed by more commands hide the checks' own exit codes.
 */
export function exitStatusIsReliable(command: string): boolean {
  const parts = shellParts(command);
  return parts.every((p) => p.op === "&&" || p.op === "");
}

/** What each check prints when it fails or passes, so one result can be read per check. */
const OUTPUT: Record<CheckFamily, { fail: RegExp[]; pass: RegExp[] }> = {
  test: {
    fail: [
      /\b[1-9][\d,]* (?:failed|failing)\b/i,
      /^\s*FAIL\b/m,
      /^--- FAIL\b/m,
      /\btest result: FAILED\b/,
      /^FAILED\b/m,
    ],
    pass: [
      /\bTests?:?\s+[\d,]+ passed\b/i,
      /\b[\d,]+ passed\b/,
      /\btest result: ok\./,
      /^ok\s+\S+/m,
      /^OK(?: \(|$)/m,
    ],
  },
  build: {
    fail: [
      /\b(?:Build|Compilation) failed\b|\bfailed to compile\b|\bbuild failed\b/i,
      /\berror TS\d+/,
      /\berror\[E\d+\]|^error: could not compile\b/m,
    ],
    pass: [
      /✓ built in\b|\bbuilt in [\d.]+m?s\b/i,
      /\b(?:Build succeeded|Compiled successfully|Build success|Successfully built)\b/i,
      /\bFinished `\w+` profile\b/,
    ],
  },
  typecheck: {
    fail: [/\berror TS\d+/, /\bFound [1-9]\d* errors?\b/, /\berror\[E\d+\]/, /:\d+: error:/],
    pass: [/\bFound 0 errors\b/, /\bSuccess: no issues found\b/, /\b0 errors\b/],
  },
  lint: {
    fail: [
      /\b[1-9]\d* problems? \([1-9]\d* errors?/,
      /\bFound [1-9]\d* errors?\b/,
      /^\s*\d+:\d+\s+error\b/m,
      /\bCode style issues found\b|\bwould reformat\b/i,
    ],
    pass: [/\bAll checks passed\b/, /\bAll matched files use Prettier\b/, /\b0 problems\b/],
  },
};
/** Failures any check can print. */
const GENERIC_FAIL = /\bERR_PNPM_\w+|\bELIFECYCLE\b|\bnpm ERR!|\bCommand failed\b/;
/** Exit codes echoed by the command: `exit 1`, `lint-exit 0`, `vite=0`, `rc: 2`. */
const EXIT_LINE =
  /^\s*([a-z][\w:-]*?)?[-_ ]?(?:exit(?: code| status)?|rc|status|code)?\s*[=:]?\s*(\d{1,3})\s*$/gim;

function echoedExits(content: string, families: CheckFamily[]): Map<CheckFamily, number> {
  const out = new Map<CheckFamily, number>();
  for (const m of content.matchAll(EXIT_LINE)) {
    const line = m[0].trim();
    if (!/exit|rc\b|status|code|=/.test(line)) continue;
    const label = (m[1] ?? "").replace(/[-_](?:exit|rc|status|code)$/, "");
    const code = Number(m[2]);
    const named = label && !/^(?:exit|rc|status|code)$/.test(label) ? familiesOfScript(label) : [];
    // An unnamed `exit N` only says something when the command runs one kind of check.
    const targets =
      named.length > 0
        ? named
        : !label || /^(?:exit|rc|status|code)$/.test(label)
          ? families.length === 1
            ? families
            : []
          : [];
    for (const f of targets) if (families.includes(f)) out.set(f, code);
  }
  return out;
}

const BACKGROUND =
  /\brunning in (?:the )?background\b|\bbackground (?:task|shell|process) (?:id|started)\b/i;

/**
 * How each check in a command went. The exit status decides for a plain `&&` chain. Otherwise
 * (a pipe, `;`, `||`) the output is read per check, so a build that printed "built in 2.6s"
 * passes even when lint, later in the same command, reported old errors.
 */
export function checkOutcomes(
  command: string,
  content: string,
  isError: boolean,
  families: CheckFamily[] = checkFamiliesOf(command),
): Partial<Record<CheckFamily, CheckOutcome>> {
  const out: Partial<Record<CheckFamily, CheckOutcome>> = {};
  const background = BACKGROUND.test(content);
  const reliable = exitStatusIsReliable(command);
  const echoed = echoedExits(content, families);
  for (const f of families) {
    if (background) out[f] = "unknown";
    else if (reliable) out[f] = isError ? "failed" : "passed";
    else if (echoed.has(f)) out[f] = echoed.get(f) === 0 ? "passed" : "failed";
    else if (OUTPUT[f].fail.some((re) => re.test(content))) out[f] = "failed";
    else if (OUTPUT[f].pass.some((re) => re.test(content))) out[f] = "passed";
    else if (families.length === 1 && GENERIC_FAIL.test(content)) out[f] = "failed";
    else out[f] = "unknown";
  }
  if (!background && !reliable)
    for (const f of passedBeforeFailure(command, content)) out[f] = "passed";
  return out;
}

/**
 * Checks that passed because a later check in the same `&&` chain ran and failed: in
 * `eslint . && tsc; echo lint-exit $?`, tsc only ran because eslint exited 0, so when tsc's output
 * shows it failing, the echoed 1 is tsc's, not eslint's. A check whose own output shows a failure
 * is never moved.
 */
function passedBeforeFailure(command: string, content: string): CheckFamily[] {
  const shows = (f: CheckFamily) => OUTPUT[f].fail.some((re) => re.test(content));
  const out: CheckFamily[] = [];
  let chain: CheckFamily[][] = [];
  const close = () => {
    const failedAt = chain.findLastIndex((fs) => fs.length === 1 && shows(fs[0]!));
    if (failedAt > 0) {
      const failed = chain[failedAt]![0]!;
      for (const fs of chain.slice(0, failedAt))
        for (const f of fs) if (f !== failed && !shows(f)) out.push(f);
    }
    chain = [];
  };
  for (const part of shellParts(command)) {
    const fs = partFamilies(part.words);
    if (fs.length > 0) chain.push(fs);
    if (part.op !== "&&") close();
  }
  close();
  return out;
}

/** One outcome for the whole command: failed if any check failed, passed if all passed. */
export function checkOutcome(command: string, content: string, isError: boolean): CheckOutcome {
  const all = Object.values(checkOutcomes(command, content, isError));
  if (all.length === 0) return isError ? "failed" : "unknown";
  if (all.includes("failed")) return "failed";
  return all.every((o) => o === "passed") ? "passed" : "unknown";
}

const SCRIPT_PROGRAMS = new Set([
  "python",
  "python3",
  "node",
  "tsx",
  "ts-node",
  "bash",
  "sh",
  "zsh",
  "deno",
  "ruby",
  "php",
  "bun",
]);

/**
 * A command that runs a script of the agent's or the project's own (`python check.py`,
 * `./scripts/verify.sh`, a heredoc). It may well be the check a claim is about, so a claim made
 * after one is never treated as having no check at all.
 */
export function runsCustomScript(command: string): boolean {
  return shellParts(command).some(({ words }) => {
    const w = program(words);
    const prog = base(w[0] ?? "");
    if (/^\.{0,2}\//.test(w[0] ?? "") && !/\.(?:md|txt|json)$/.test(w[0]!)) return true;
    if (!SCRIPT_PROGRAMS.has(prog)) return false;
    const args = w.slice(1);
    if (args.some((a) => a === "--version" || a === "-V")) return false;
    return args.some(
      (a) => a === "-" || a === "-c" || a === "-e" || /\.\w+$/.test(a) || a.startsWith("<<"),
    );
  });
}

/** Script files a command runs: `node shots.mjs`, `python3 tools/chk.py`, `./scripts/x.sh`. */
export function scriptFilesRun(command: string): string[] {
  const out: string[] = [];
  for (const { words } of shellParts(command)) {
    const w = program(words);
    const first = w[0] ?? "";
    if (/^\.{0,2}\//.test(first) || /\.(?:sh|py|m?js|cjs|ts|rb)$/.test(first)) out.push(first);
    if (SCRIPT_PROGRAMS.has(base(first)))
      out.push(
        ...w
          .slice(1)
          .filter((a) => !a.startsWith("-") && /\.\w+$/.test(a))
          .slice(0, 1),
      );
  }
  return out;
}

/** Files that don't change what tests, the build or lint check. */
export function isDocsPath(path: string): boolean {
  return (
    /\.(?:md|mdx|markdown|txt|rst|adoc|log)$/i.test(path) ||
    /(?:^|\/)docs?\//i.test(path) ||
    /(?:^|\/)(?:LICENSE|NOTICE|AUTHORS|CODEOWNERS)$/.test(path)
  );
}

const REDIRECT_TARGET_IGNORED = /^(?:\/dev\/|&\d)|\.(?:log|txt|out|json|xml|csv|html)$/i;

/**
 * The path as the command wrote it: shell parsing turns spaces inside quotes into `_`, so
 * `"/a/supply chain/x.py"` comes back as `/a/supply_chain/x.py`.
 */
function asWritten(path: string, command: string): string {
  if (!path.includes("_") || command.includes(path)) return path;
  const re = new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/_/g, "[ _]"));
  return re.exec(command)?.[0] ?? path;
}

/**
 * Files a shell command edits in place: `sed -i`, `perl -pi`, a redirect or `tee` to a file,
 * and git commands that rewrite the working tree. Returns the paths it names, or `[""]` when it
 * edits without naming one (`git checkout main`). Formatters (`prettier --write`) don't count:
 * they don't change what the code does. Files in temp directories are scratch, unless they're
 * in the project directory `cwd`.
 */
export function shellEdits(command: string, cwd?: string): string[] {
  const out: string[] = [];
  const inProject = (p: string) => !!cwd && (p === cwd || p.startsWith(`${cwd}/`));
  const scratchPath = (p: string) => isTempPath(p) && !inProject(p);
  /** After `cd /tmp/x` (or `cd $S`), relative paths are scratch files, not the project. */
  let inScratch = false;
  const scratch = (p: string) => inScratch && !!p && !p.startsWith("/") && !p.startsWith("~");
  const add = (...paths: string[]) => {
    for (const p of paths) if (!scratch(p)) out.push(asWritten(p, command));
  };
  for (const { words } of shellParts(command)) {
    const w = program(words);
    const prog = base(w[0] ?? "");
    const args = w.slice(1);
    const files = args.filter((a) => !a.startsWith("-"));
    if (prog === "cd") {
      const dir = files[0] ?? "";
      inScratch =
        scratchPath(dir.replace(/\/$/, "")) || dir.startsWith("$")
          ? true
          : dir.startsWith("/") || dir.startsWith("~") || !dir
            ? false
            : inScratch;
      continue;
    }
    if (prog === "sed" && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")))
      add(files[files.length - 1] ?? "");
    else if (prog === "perl" && args.some((a) => /^-\w*i/.test(a)))
      add(files[files.length - 1] ?? "");
    else if (prog === "tee") add(...files.filter((f) => !REDIRECT_TARGET_IGNORED.test(f)));
    else if (prog === "patch") add("");
    else if (
      prog === "git" &&
      /^(?:checkout|switch|restore|apply|am|merge|rebase|pull|cherry-pick|revert)$/.test(
        files[0] ?? "",
      ) &&
      // `git checkout -b new` starts a branch from where you are: no file changes
      !args.some((a) => /^-[bBc]$|^--(?:create|orphan)$/.test(a))
    )
      add("");
    else if (prog === "git" && files[0] === "reset" && args.includes("--hard")) add("");
    else if (prog === "git" && files[0] === "stash" && /^(?:pop|apply)$/.test(files[1] ?? ""))
      add("");
    if (partFamilies(words).length > 0) continue; // `pnpm test > out` is a check, not an edit
    for (let i = 0; i < words.length; i++) {
      const m = /^(?:\d|&)?>>?(.*)$/.exec(words[i]!);
      if (!m) continue;
      const target = m[1] || words[i + 1] || "";
      if (target && !REDIRECT_TARGET_IGNORED.test(target)) add(target);
    }
  }
  return out.filter((p) => !p || (!scratchPath(p) && !isDocsPath(p)));
}
