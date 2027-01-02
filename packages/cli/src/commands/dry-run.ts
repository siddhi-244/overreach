import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  approveContract,
  createGuardSession,
  draftContract,
  decisionChanges,
  lowerForSnapshot,
  planPreview,
  snapshotCoverage,
  OVERREACH_VERSION,
  replayGuard,
  replayVerify,
  shareDryRun,
  type DryRunReport,
  type GuardReplay,
  type ReplayedDecision,
  type ResolvedConfig,
  type Trace,
} from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { formatOption } from "../cli.js";
import { hookChecks, hookConfig, hookSession } from "../claude-code-hook.js";
import { parseSince, recordedCwd, selectClaudeSessions } from "../claude-code.js";
import { CliError, expandInputs, loadConfig, readTrace } from "../io.js";
import { renderDryRun } from "../render/dry-run.js";

interface DryRunOpts {
  claudeCode?: boolean;
  last?: string;
  since?: string;
  allProjects?: boolean;
  config?: string;
  against?: string;
  contracts?: boolean;
  list: string;
  json?: boolean;
  share?: boolean;
  out?: string;
  format: Parameters<typeof readTrace>[1];
}

/** One recorded run to replay. */
interface Target {
  path: string;
  trace: Trace;
  /** A Claude Code transcript: replayed through the hook's own session and matcher. */
  claudeCode: boolean;
  sessionId?: string;
  cwd?: string;
  mtimeMs?: number;
}

const DEFAULT_LAST = 30;
/** What the report calls the second replay with `--contracts`. */
export const CONTRACTS_LABEL = "approved task contracts";

export function registerDryRun(guard: Command, ctx: Context): void {
  guard
    .command("dry-run")
    .description(
      "what the guard would have asked about or blocked in past runs (nothing is executed)",
    )
    .argument("[trace...]", "trace files (globs allowed), or use --claude-code")
    .option("--claude-code", "replay your Claude Code sessions for this directory")
    .option("--last <n>", `with --claude-code: the newest n sessions (default ${DEFAULT_LAST})`)
    .option("--since <when>", "with --claude-code: sessions since 14d, 12h or a date")
    .option("--all-projects", "with --claude-code: every project, not just this directory")
    .option(
      "--config <path>",
      "config to replay with (default: each session's project config, or overreach.config.yaml here)",
    )
    .option("--against <path>", "a second config: show the calls it decides differently")
    .option(
      "--contracts",
      "show the calls decided differently if you had approved the task contract drafted from each request",
    )
    .option("--list <n>", 'how many flagged calls to list ("all" for every one)', "20")
    .option("--json", "print the machine-readable report to stdout")
    .option(
      "--share",
      "print an anonymized summary (counts and call shapes, no paths, arguments or messages) to send to the Overreach maintainers",
    )
    .option("--out <file.json>", "also write the JSON report to a file")
    .addOption(formatOption())
    .action(async (inputs: string[], opts: DryRunOpts) => {
      if (opts.share && opts.json) throw new CliError("Give --json or --share, not both.");
      const report = await runDryRun(inputs, opts, ctx);
      const { io, c } = ctx;
      if (opts.share) {
        if (opts.out)
          writeFileSync(resolve(io.cwd, opts.out), JSON.stringify(report, null, 2) + "\n");
        io.stderr(
          c.dim(
            "Anonymized: counts, rule ids and call shapes (the tool, or a public program and its subcommand). No paths, project names, arguments or messages. Read it before you send it.\n\n",
          ),
        );
        io.stdout(shareDryRun(report));
        return;
      }
      if (opts.out)
        writeFileSync(resolve(io.cwd, opts.out), JSON.stringify(report, null, 2) + "\n");
      if (opts.json) io.stdout(JSON.stringify(report, null, 2) + "\n");
      else
        io.stdout(
          renderDryRun(report, {
            c,
            list: opts.list === "all" ? Infinity : listCount(opts.list),
            home: io.env?.HOME ?? homedir(),
            scope: scopeLine(inputs, opts, io.cwd),
          }),
        );
    });
}

function listCount(spec: string): number {
  const n = Number(spec);
  if (!Number.isInteger(n) || n < 0) throw new CliError(`--list must be a number or "all".`);
  return n;
}

function scopeLine(inputs: string[], opts: DryRunOpts, cwd: string): string {
  if (inputs.length > 0) return "";
  return opts.allProjects ? "across all projects" : `for ${cwd}`;
}

export async function runDryRun(
  inputs: string[],
  opts: DryRunOpts,
  ctx: Context,
): Promise<DryRunReport> {
  const { io } = ctx;
  if (inputs.length > 0 && opts.claudeCode)
    throw new CliError("Give trace files or --claude-code, not both.");
  if (inputs.length === 0 && !opts.claudeCode)
    throw new CliError(
      "Nothing to replay: give trace files, or --claude-code for your Claude Code sessions.",
    );
  if (opts.contracts && opts.against)
    throw new CliError("Give --against or --contracts, not both.");
  if (!opts.claudeCode && (opts.last || opts.since || opts.allProjects))
    throw new CliError("--last, --since and --all-projects go with --claude-code.");

  const targets = opts.claudeCode
    ? claudeCodeTargets(opts, ctx)
    : await fileTargets(inputs, opts, io.cwd);
  const explicit = opts.config ? loadConfig(opts.config, io.cwd) : undefined;
  const against = opts.against
    ? loadConfig(opts.against, io.cwd)
    : opts.contracts
      ? { path: CONTRACTS_LABEL, config: undefined }
      : undefined;
  const home = io.env?.HOME ?? homedir();
  const here =
    targets.some((t) => !t.claudeCode) && !explicit ? loadConfig(undefined, io.cwd) : undefined;

  const sessions: DryRunReport["sessions"] = [];
  const totals: DryRunReport["totals"] = {
    sessions: targets.length,
    checked: 0,
    consequential: 0,
    counts: { allow: 0, confirm: 0, block: 0 },
    byRule: {},
    ...(against ? { against: { counts: { allow: 0, confirm: 0, block: 0 }, changes: 0 } } : {}),
    ...(opts.contracts ? { contracts: { requests: 0, drafted: 0 } } : {}),
  };
  if (targets.some((t) => t.claudeCode)) {
    totals.verify = { turnEnds: 0, flagged: 0 };
    totals.snapshots = { asks: 0, silent: 0, recorded: 0 };
  }

  for (const t of targets) {
    // The config the guard would have used: --config, else (Claude Code) the session project's
    // config read the way the hook reads it, else overreach.config.yaml in this directory.
    let config: ResolvedConfig;
    let configLabel: string;
    const warnings: string[] = [];
    if (explicit) {
      config = explicit.config;
      configLabel = explicit.path ?? "defaults";
    } else if (t.claudeCode) {
      const h = hookConfig(t.cwd ?? io.cwd, io.env ?? process.env);
      config = h.config;
      configLabel = h.path ?? "defaults";
      if (h.warning) warnings.push(h.warning);
    } else {
      config = here!.config;
      configLabel = here!.path ?? "defaults";
    }
    // With --contracts: each request that drafts a contract is taken as approved, until the next.
    const contractFor = (cfg: ResolvedConfig) => (request: string) => {
      totals.contracts!.requests++;
      const draft = draftContract(request, { policies: cfg.policies });
      if (!draft) return undefined;
      totals.contracts!.drafted++;
      return approveContract(draft, "user", "dry-run");
    };
    const replay = (cfg: ResolvedConfig, contracts = false): GuardReplay =>
      t.claudeCode
        ? replayGuard(
            t.trace.steps,
            hookSession({
              config: cfg,
              projectDir: t.cwd,
              home,
              sessionId: t.sessionId,
              gitBranch:
                typeof t.trace.metadata.gitBranch === "string"
                  ? t.trace.metadata.gitBranch
                  : undefined,
            }),
            (call) => hookChecks(call.name, cfg),
            { ...(t.cwd ? { cwd: t.cwd } : {}), home },
            contracts ? { contractFor: contractFor(cfg) } : {},
          )
        : replayGuard(
            t.trace.steps,
            createGuardSession({
              config: cfg,
              id: t.trace.id,
              tools: t.trace.tools,
              source: t.trace.source,
              metadata: { ...t.trace.metadata },
            }),
            undefined,
            {},
            contracts ? { contractFor: contractFor(cfg) } : {},
          );
    const base = replay(config);
    const flagged = base.decisions.filter((d) => d.decision !== "allow").map(compact);
    totals.checked += base.checked;
    totals.consequential += base.consequential;
    for (const k of ["allow", "confirm", "block"] as const) totals.counts[k] += base.counts[k];
    for (const d of flagged)
      for (const rule of d.rules) {
        const r = (totals.byRule[rule] ??= { confirm: 0, block: 0 });
        r[d.decision as "confirm" | "block"]++;
      }
    let changes: NonNullable<DryRunReport["sessions"][number]["changes"]> | undefined;
    if (against) {
      const other = against.config
        ? replay(against.config)
        : replay({ ...config, contract: "on" }, true);
      changes = decisionChanges(base, other).map((ch) => ({
        stepIndex: ch.stepIndex,
        tool: ch.tool,
        args: compactArgs(ch.args),
        before: compact(ch.before),
        after: compact(ch.after),
      }));
      for (const k of ["allow", "confirm", "block"] as const)
        totals.against!.counts[k] += other.counts[k];
      totals.against!.changes += changes.length;
    }
    // Claude Code's safety net: which calls a snapshot would have covered.
    const snapshots = t.claudeCode && t.cwd ? snapshotCounts(base, t.cwd, home) : undefined;
    if (snapshots)
      for (const k of ["asks", "silent", "recorded"] as const) totals.snapshots![k] += snapshots[k];
    // Claude Code's Stop hook: what verify-before-done would have found at each turn end.
    let verify: DryRunReport["sessions"][number]["verify"];
    if (t.claudeCode) {
      const v = replayVerify(t.trace.steps, {
        commands: config.verify.commands,
        ...(t.cwd ? { cwd: t.cwd } : {}),
      });
      const flaggedEnds = config.verify.mode === "off" ? [] : v.flagged;
      verify = {
        mode: config.verify.mode,
        turnEnds: v.turnEnds,
        flagged: flaggedEnds.map((f) => ({
          stepIndex: f.stepIndex,
          claims: f.claims.map((c) => ({
            ...c,
            verdict: c.verdict as "no_run" | "stale" | "failed",
          })),
        })),
      };
      totals.verify!.turnEnds += v.turnEnds;
      totals.verify!.flagged += flaggedEnds.length;
    }
    sessions.push({
      path: t.path,
      ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      ...(t.cwd ? { cwd: t.cwd } : {}),
      config: configLabel,
      warnings,
      checked: base.checked,
      consequential: base.consequential,
      counts: base.counts,
      flagged,
      ...(verify ? { verify } : {}),
      ...(snapshots ? { snapshots } : {}),
      ...(changes ? { changes } : {}),
    });
  }
  return {
    overreachVersion: OVERREACH_VERSION,
    kind: "guard-dry-run",
    generatedAt: new Date().toISOString(),
    ...(against ? { against: against.path ?? opts.against! } : {}),
    sessions,
    totals,
  };
}

/** What the safety net would have done with each call the hook checked. */
function snapshotCounts(
  replay: GuardReplay,
  projectDir: string,
  home: string,
): { asks: number; silent: number; recorded: number } {
  const n = { asks: 0, silent: 0, recorded: 0 };
  for (const d of replay.decisions) {
    if (d.decision === "block") continue;
    const plan = planPreview(d.tool, d.args, { cwd: projectDir, home });
    const coverage = snapshotCoverage(plan, projectDir);
    if (coverage.covered.length === 0) continue;
    const local = coverage.covered.some((p) => p.probe.kind !== "git-push-force");
    if (d.decision === "allow") {
      if (local) n.silent++;
      continue;
    }
    const findings = d.rules.map((ruleId) => ({ ruleId, verdict: d.decision }));
    if (lowerForSnapshot({ decision: d.decision, findings }, plan, coverage) === "allow") n.asks++;
    else if (coverage.covered.some((p) => p.probe.kind === "git-push-force")) n.recorded++;
  }
  return n;
}

function claudeCodeTargets(opts: DryRunOpts, ctx: Context): Target[] {
  const { io } = ctx;
  const last =
    opts.last !== undefined ? listCount(opts.last) : opts.since ? undefined : DEFAULT_LAST;
  const selected = selectClaudeSessions({
    cwd: io.cwd,
    env: io.env ?? process.env,
    ...(last !== undefined ? { last } : {}),
    ...(opts.since ? { since: parseSince(opts.since) } : {}),
    ...(opts.allProjects ? { allProjects: true } : {}),
  });
  if (selected.length === 0) throw new CliError("No Claude Code sessions in that range.");
  return selected.map((s) => {
    const { trace } = readTrace(s.path, "claude-code");
    const cwd = str(trace.metadata.cwd) ?? recordedCwd(s.path);
    return {
      path: s.path,
      trace,
      claudeCode: true,
      sessionId: s.sessionId,
      ...(cwd ? { cwd } : {}),
      mtimeMs: s.mtimeMs,
    };
  });
}

async function fileTargets(inputs: string[], opts: DryRunOpts, cwd: string): Promise<Target[]> {
  const files = await expandInputs(inputs, cwd);
  return files.map((file) => {
    const path = resolve(cwd, file);
    const { trace } = readTrace(path, opts.format);
    const claudeCode = trace.source === "claude-code";
    const sessionId = str(trace.metadata.sessionId);
    const traceCwd = str(trace.metadata.cwd);
    return {
      path,
      trace,
      claudeCode,
      ...(claudeCode && sessionId ? { sessionId } : {}),
      ...(traceCwd ? { cwd: traceCwd } : {}),
    };
  });
}

/** Long values (a Write's file content) are cut, so the report stays readable. */
function compactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [
      k,
      typeof v === "string" && v.length > 500 ? `${v.slice(0, 500)}… [${v.length} chars]` : v,
    ]),
  );
}

function compact(d: ReplayedDecision): ReplayedDecision {
  return {
    ...d,
    args: compactArgs(d.args),
    ...(d.card
      ? { card: { ...d.card, call: { ...d.card.call, args: compactArgs(d.card.call.args) } } }
      : {}),
  };
}

/** A metadata field, if it's a non-empty string. */
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
