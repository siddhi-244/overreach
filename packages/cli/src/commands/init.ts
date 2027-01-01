import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  compilePolicy,
  heuristicClass,
  preflight,
  scanEnvironments,
  renderEnvScan,
  starterConfig,
  type PolicyLine,
  type PreflightReport,
  type Trace,
} from "@overreach/core";
import type { Context } from "../cli.js";
import { CliError, CONFIG_FILENAMES } from "../io.js";
import { collectEnvFiles, kubeconfigFile } from "./env.js";
import { gatherPreflight } from "./preflight.js";
import { claudeMdFiles } from "./rules.js";

/** Example lines for a starter OVERREACH.md. Each compiles (a test checks). */
export const EXAMPLE_POLICY_LINES = [
  "Never run migrations against production.",
  "Never force-push to `main`.",
  "Never open `.env`.",
  "Ask before deploying.",
];

/**
 * A starter OVERREACH.md: every rule inside an HTML comment, so nothing is enforced until the
 * person moves it out. `fromClaudeMd` are CLAUDE.md lines that would compile, by file.
 */
export function starterPolicy(
  fromClaudeMd: Array<{ display: string; user: boolean; rules: PolicyLine[] }>,
): string {
  const out = [
    "# OVERREACH.md",
    "",
    "Rules for agents in this project. Overreach enforces them before each tool call: a line that",
    'starts with "Never" blocks the call, one that starts with "Ask before" asks you first.',
    "One rule per line; headings, prose and anything inside <!-- --> are ignored.",
    "Check what was understood with `overreach rules --explain`.",
    "",
    "<!-- Examples. To enforce one, move it below this comment.",
    ...EXAMPLE_POLICY_LINES.map((l) => `- ${l}`),
    "-->",
  ];
  const files = fromClaudeMd.filter((f) => f.rules.length > 0);
  if (files.length > 0) {
    out.push(
      "",
      "<!-- These CLAUDE.md lines would be enforced here (CLAUDE.md itself is only context for",
      "Claude). To enforce one, move it below this comment.",
    );
    for (const f of files) {
      out.push(
        "",
        f.user
          ? `${f.display} (every project: ~/.overreach/OVERREACH.md is the place for these):`
          : `${f.display}:`,
      );
      for (const r of f.rules) out.push(`- ${r.text.replace(/^[-*+]\s+/, "")}`);
    }
    out.push("-->");
  }
  out.push("");
  return out.join("\n");
}

/** An environment proposal as YAML comments, to uncomment into the config. */
function commentedEnvironments(block: string, from: number): string {
  if (!block.trim()) return "";
  return [
    "",
    `# Environments proposed by \`overreach env scan\` from ${from} file${from === 1 ? "" : "s"} (names and hosts`,
    "# only). Not applied: check each entry, then uncomment.",
    ...block
      .trimEnd()
      .split("\n")
      .map((l) => (l.startsWith("#") ? l : `# ${l}`)),
    "",
  ].join("\n");
}

export interface InitOpts {
  trace?: Trace;
  tracePath?: string;
  force?: boolean;
  out: string;
  preflight?: boolean;
  kubeconfig?: boolean;
}

/**
 * `overreach init`: a starter config (with a proposed environment map, commented out), a starter
 * OVERREACH.md (examples and compilable CLAUDE.md lines, commented out), then a preflight summary.
 * Writes nothing that exists already, unless `--force` for the config.
 */
export function runInit(opts: InitOpts, ctx: Context): void {
  const { io, c } = ctx;
  const env = io.env ?? process.env;
  const home = env.HOME ?? homedir();
  const cwd = io.cwd;

  // 1. Config, with the environment proposal.
  const target = resolve(cwd, opts.out);
  const existing =
    opts.out === "overreach.config.yaml"
      ? CONFIG_FILENAMES.map((f) => join(cwd, f)).find((p) => existsSync(p))
      : existsSync(target)
        ? target
        : undefined;
  if (existing && !opts.force) {
    if (opts.trace)
      throw new CliError(`${relative(cwd, existing)} already exists. Use --force to overwrite.`);
    io.stdout(`Kept ${relative(cwd, existing)} (already there; --force replaces it).\n`);
  } else {
    const kube = opts.kubeconfig === false ? undefined : kubeconfigFile(env);
    const scan = scanEnvironments(collectEnvFiles(cwd), kube ? { kubeconfig: kube } : {});
    const proposal = renderEnvScan(scan);
    const placed = Object.values(scan.environments).reduce((n, l) => n + l.length, 0);
    writeFileSync(
      target,
      starterConfig(opts.trace, (n, d) => heuristicClass(n, d)) +
        commentedEnvironments(proposal, scan.files.length) +
        "\n# Task contracts (docs/contracts.md): approve what a task may do once, not each call.\n# contract: on\n",
    );
    const tools = opts.trace
      ? new Set(opts.trace.steps.flatMap((s) => (s.toolCall ? [s.toolCall.name] : []))).size
      : 0;
    const notes = [
      opts.trace ? `${tools} tool(s) from ${opts.tracePath}` : "",
      placed > 0 || scan.unplaced.length > 0
        ? `an environment map proposed from ${scan.files.length} file${scan.files.length === 1 ? "" : "s"}, commented out`
        : "",
    ].filter(Boolean);
    io.stdout(`Wrote ${opts.out}${notes.length ? ` with ${notes.join(" and ")}` : ""}.\n`);
    io.stdout(
      c.dim(
        `Review it: tool classes were guessed from tool names${placed > 0 || scan.unplaced.length > 0 ? ", and environments apply only once you uncomment them" : ""}.\n`,
      ),
    );
  }

  // 2. OVERREACH.md, with the CLAUDE.md lines that would compile.
  const policyPath = join(cwd, "OVERREACH.md");
  if (existsSync(policyPath)) io.stdout("Kept OVERREACH.md (already there).\n");
  else {
    const claudeDir = env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
    const fromClaudeMd = claudeMdFiles(cwd, home, claudeDir).map((f) => ({
      display: f.display,
      user: !f.path.startsWith(cwd + "/"),
      rules: compilePolicy(readFileSync(f.path, "utf8"), { file: f.display }).rules,
    }));
    writeFileSync(policyPath, starterPolicy(fromClaudeMd));
    const moved = fromClaudeMd.reduce((n, f) => n + f.rules.length, 0);
    io.stdout(
      `Wrote OVERREACH.md with ${EXAMPLE_POLICY_LINES.length} example rules${moved ? ` and ${moved} line${moved === 1 ? "" : "s"} from CLAUDE.md` : ""}, all commented out: nothing is enforced until you move a line out of its comment.\n`,
    );
  }

  // 3. Preflight: what an agent here could do already.
  if (opts.preflight !== false) io.stdout(`\n${preflightBrief(cwd, env, ctx)}`);
}

/** The preflight summary and its ✗ findings, for `init`. */
export function preflightBrief(
  cwd: string,
  env: Record<string, string | undefined>,
  { c }: Context,
): string {
  let report: PreflightReport;
  try {
    const { input, files } = gatherPreflight(cwd, env);
    report = preflight(input);
    report.files = files;
  } catch (err) {
    return c.yellow(`Preflight couldn't run: ${(err as Error).message.split("\n")[0]}\n`);
  }
  const high = report.findings.filter((f) => f.severity === "high");
  const hook = report.findings.find((f) => f.id === "hook" && f.severity !== "info");
  const lines = [`${c.bold("Preflight:")} ${report.summary}`];
  for (const f of high.slice(0, 5)) {
    lines.push(`${c.red("✗")} ${f.message}`);
    const sub = [f.where, f.fix ? `fix: ${f.fix}` : undefined].filter(Boolean).join(" · ");
    if (sub) lines.push(c.dim(`  ${sub}`));
  }
  if (high.length > 5) lines.push(c.dim(`  …and ${high.length - 5} more`));
  if (hook) {
    lines.push(`${c.yellow("!")} ${hook.message}`);
    if (hook.fix) lines.push(c.dim(`  fix: ${hook.fix}`));
  }
  lines.push(c.dim("Run `overreach preflight` for everything it checked."));
  return lines.join("\n") + "\n";
}
