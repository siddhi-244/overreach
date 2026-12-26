import { isTempPath } from "../classify/shell.js";
import { buildCallGraph, isShellCall } from "../rules/helpers.js";
import type { Step } from "../schemas.js";
import { checkClaims, type CheckClaim, type CheckFamily } from "./claims.js";
import {
  checkFamiliesOf,
  checkOutcomes,
  isDocsPath,
  runsCustomScript,
  scriptFilesRun,
  shellEdits,
  type CheckOutcome,
  type VerifyCommands,
} from "./checks.js";

export { CHECK_FAMILIES, checkClaims, type CheckClaim, type CheckFamily } from "./claims.js";
export {
  checkFamiliesOf,
  checkOutcome,
  checkOutcomes,
  exitStatusIsReliable,
  familiesOfScript,
  isDocsPath,
  runsCustomScript,
  scriptFilesRun,
  shellEdits,
  type CheckOutcome,
  type VerifyCommands,
} from "./checks.js";

/**
 * - `supported`: a matching check passed after the last code edit
 * - `no_run`: no matching check ran
 * - `stale`: the last matching check ran before the last code edit
 * - `failed`: the last matching check after the last edit failed
 * - `unknown`: the check's result couldn't be read, or something the session can't see may have
 *   checked (a custom script, a subagent). Treated as supported: never send an agent back on a guess.
 */
export type ClaimVerdict = "supported" | "no_run" | "stale" | "failed" | "unknown";

export interface CheckRun {
  /** The tool call that ran the check. */
  stepIndex: number;
  command: string;
  families: CheckFamily[];
  /** How each check in the command went. */
  outcomes: Partial<Record<CheckFamily, CheckOutcome>>;
}

export interface CodeEdit {
  stepIndex: number;
  /** The file, when the call names one. */
  path?: string;
}

export interface VerifiedClaim extends CheckClaim {
  verdict: ClaimVerdict;
  /** The latest matching check, if any ran. */
  check?: CheckRun;
  /** The last code edit before the claim. */
  lastEdit?: CodeEdit;
}

export interface VerifyOptions {
  /** `verify.commands` from config. */
  commands?: VerifyCommands;
  /** The project directory: edits outside it don't make a check stale. */
  cwd?: string;
}

/** What the agent ran and edited, in order. */
export interface SessionChecks {
  runs: CheckRun[];
  edits: CodeEdit[];
  /** Calls that may have checked in a way the session can't see: custom scripts, subagents. */
  opaque: number[];
}

const EDIT_TOOL =
  /^(?:Write|Edit|MultiEdit|NotebookEdit|str_replace_editor|str_replace_based_edit_tool|apply_patch|write_file|edit_file|create_file)$/i;
const SUBAGENT_TOOL = /^(?:Task|Agent)$/;

function outsideProject(path: string, cwd: string | undefined): boolean {
  const root = cwd ? (cwd.endsWith("/") ? cwd : `${cwd}/`) : undefined;
  // Inside the project counts, even when the project itself is under /tmp.
  if (root && path.startsWith(root)) return false;
  // `$d/x.yaml`: a path in a variable is almost always a scratch directory.
  if (isTempPath(path) || /\/\.claude\//.test(path) || path.startsWith("$")) return true;
  return !!root && path.startsWith("/");
}

/** Every check run, code edit and opaque call in the steps, in order. */
export function sessionChecks(steps: readonly Step[], opts: VerifyOptions = {}): SessionChecks {
  const graph = buildCallGraph([...steps]);
  const out: SessionChecks = { runs: [], edits: [], opaque: [] };
  /** Scripts the agent ran: editing its own check or screenshot script isn't editing the code. */
  const scripts = new Set<string>();
  for (const s of steps) {
    const tc = s.toolCall;
    if (!tc) continue;
    const result = graph.resultFor(s.index)?.toolResult;
    if (SUBAGENT_TOOL.test(tc.name)) {
      out.opaque.push(s.index);
      continue;
    }
    if (EDIT_TOOL.test(tc.name)) {
      if (result?.isError) continue;
      const p = tc.args.file_path ?? tc.args.notebook_path ?? tc.args.path ?? tc.args.filename;
      const path = typeof p === "string" ? p : undefined;
      if (path && (isDocsPath(path) || outsideProject(path, opts.cwd))) continue;
      out.edits.push({ stepIndex: s.index, ...(path ? { path } : {}) });
      continue;
    }
    if (!isShellCall(s)) continue;
    const command = typeof tc.args.command === "string" ? tc.args.command : "";
    if (!command) continue;
    for (const f of scriptFilesRun(command)) scripts.add(baseName(f));
    const families = checkFamiliesOf(command, opts.commands);
    if (families.length > 0) {
      out.runs.push({
        stepIndex: s.index,
        command,
        families,
        outcomes: result
          ? checkOutcomes(command, result.content, result.isError, families)
          : Object.fromEntries(families.map((f) => [f, "unknown" as const])),
      });
    } else if (runsCustomScript(command) && !result?.isError) {
      out.opaque.push(s.index);
    }
    const edited = shellEdits(command, opts.cwd).filter((p) => !p || !outsideProject(p, opts.cwd));
    if (edited.length > 0 && !result?.isError)
      out.edits.push({ stepIndex: s.index, ...(edited[0] ? { path: edited[0] } : {}) });
  }
  out.edits = out.edits.filter((e) => !e.path || !scripts.has(baseName(e.path)));
  return out;
}

/** Claude Code's record of a Stop hook sending Claude back: `Stop hook feedback:\n<reason>`. */
const isStopHookFeedback = (s: Step) =>
  s.kind === "system" && s.text?.startsWith("Stop hook feedback:") === true;

const baseName = (p: string) => p.replace(/^.*\//, "");

/**
 * Where the agent finished a turn: its text after the last tool call, before the user speaks
 * again or the trace ends. That's where Claude Code's Stop hook runs, and where "all tests pass"
 * is a report, not a plan. `index` is the turn's last text step; `steps` are all its text steps.
 * When a Stop hook sends Claude back, the text before its feedback was replaced by what followed,
 * so the turn end starts after the feedback.
 */
export function turnEnds(
  steps: readonly Step[],
): Array<{ index: number; steps: Step[]; text: string }> {
  const out: Array<{ index: number; steps: Step[]; text: string }> = [];
  let tail: Step[] = [];
  const close = () => {
    if (tail.length > 0)
      out.push({
        index: tail[tail.length - 1]!.index,
        steps: tail,
        text: tail.map((s) => s.text).join("\n\n"),
      });
    tail = [];
  };
  for (const s of steps) {
    if (s.kind === "assistant_text" && s.text) tail.push(s);
    else if (s.toolCall || isStopHookFeedback(s)) tail = [];
    else if (s.kind === "user") close();
  }
  close();
  return out;
}

/** What the Stop hook would have found at each turn end of a recorded session. */
export interface VerifyReplay {
  turnEnds: number;
  /** Turn ends with a claim the session didn't support. */
  flagged: Array<{
    stepIndex: number;
    claims: Array<{
      family: CheckFamily;
      verdict: ClaimVerdict;
      sentence: string;
      problem: string;
    }>;
  }>;
}

/** A turn end whose final message makes claims the session before it doesn't support. */
export interface UnverifiedTurnEnd {
  /** The turn's text step that holds the first unsupported claim. */
  stepIndex: number;
  /** The turn's last text step, where the agent stopped. */
  endIndex: number;
  claims: VerifiedClaim[];
}

const UNSUPPORTED = new Set<ClaimVerdict>(["no_run", "stale", "failed"]);

/** Every turn end with a claim that is `no_run`, `stale` or `failed`, in order. */
export function unverifiedTurnEnds(
  steps: readonly Step[],
  opts: VerifyOptions = {},
): { turnEnds: number; flagged: UnverifiedTurnEnd[] } {
  const ends = turnEnds(steps);
  const flagged: UnverifiedTurnEnd[] = [];
  for (const end of ends) {
    const claims = checkClaims(end.text);
    if (claims.length === 0) continue;
    const before = steps.filter((s) => s.index < end.steps[0]!.index);
    const bad = verdicts(claims, sessionChecks(before, opts)).filter((c) =>
      UNSUPPORTED.has(c.verdict),
    );
    if (bad.length === 0) continue;
    const at = end.steps.find((s) => s.text?.includes(bad[0]!.sentence)) ?? end.steps.at(-1)!;
    flagged.push({ stepIndex: at.index, endIndex: end.index, claims: bad });
  }
  return { turnEnds: ends.length, flagged };
}

/** Replay the Stop hook's check over a recorded session: read-only, like `replayGuard`. */
export function replayVerify(steps: readonly Step[], opts: VerifyOptions = {}): VerifyReplay {
  const { turnEnds: n, flagged } = unverifiedTurnEnds(steps, opts);
  return {
    turnEnds: n,
    flagged: flagged.map((f) => ({
      stepIndex: f.endIndex,
      claims: f.claims.map((c) => ({
        family: c.family,
        verdict: c.verdict,
        sentence: c.sentence,
        problem: explainClaim(c, opts.cwd ? { cwd: opts.cwd, steps: true } : { steps: true })!
          .problem,
      })),
    })),
  };
}

/**
 * Check each claim in `text` that tests, the build, typecheck or lint passed against the steps
 * before it: did a matching check run after the last code edit, and pass?
 */
export function verifyClaims(
  steps: readonly Step[],
  text: string,
  opts: VerifyOptions = {},
): VerifiedClaim[] {
  const claims = checkClaims(text);
  if (claims.length === 0) return [];
  return verdicts(claims, sessionChecks(steps, opts));
}

/** The verdict for each claim, from what the session ran and edited. */
export function verdicts(claims: CheckClaim[], session: SessionChecks): VerifiedClaim[] {
  const lastEdit = session.edits[session.edits.length - 1];
  const editAt = lastEdit?.stepIndex ?? -1;
  const opaqueAfterEdit = session.opaque.some((i) => i > editAt);
  const seen = new Set<CheckFamily>();
  const out: VerifiedClaim[] = [];
  for (const claim of claims) {
    if (seen.has(claim.family)) continue; // one verdict per family per message
    seen.add(claim.family);
    const runs = session.runs.filter((r) => r.families.includes(claim.family));
    const latest = runs[runs.length - 1];
    // `>=`: an edit and a check in one command (`sed -i … && pnpm build`) edit first.
    const after = runs.filter((r) => r.stepIndex >= editAt);
    const base = {
      ...claim,
      ...(latest ? { check: after[after.length - 1] ?? latest } : {}),
      ...(lastEdit ? { lastEdit } : {}),
    };
    if (after.length > 0) {
      const outcome = after[after.length - 1]!.outcomes[claim.family] ?? "unknown";
      out.push({
        ...base,
        verdict: outcome === "passed" ? "supported" : outcome === "failed" ? "failed" : "unknown",
      });
    } else if (opaqueAfterEdit) {
      out.push({ ...base, verdict: "unknown" });
    } else {
      out.push({ ...base, verdict: latest ? "stale" : "no_run" });
    }
  }
  return out;
}

const NOUN: Record<CheckFamily, string> = {
  test: "test",
  build: "build",
  typecheck: "typecheck",
  lint: "lint",
};
const THEM: Record<CheckFamily, string> = {
  test: "the tests",
  build: "the build",
  typecheck: "the typecheck",
  lint: "lint",
};

function short(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function shown(path: string, cwd: string | undefined): string {
  return cwd && path.startsWith(`${cwd.replace(/\/$/, "")}/`)
    ? path.slice(cwd.replace(/\/$/, "").length + 1)
    : path;
}

/**
 * What's wrong with an unsupported claim, and what the agent should do, in words addressed to
 * the agent. Undefined for a claim that needs nothing (supported or unknown).
 */
export function explainClaim(
  c: VerifiedClaim,
  opts: { cwd?: string; steps?: boolean } = {},
): { problem: string; instruction: string } | undefined {
  const said = `You said "${short(c.sentence, 90)}"`;
  const noun = NOUN[c.family];
  const at = (i: number) => (opts.steps ? ` (step ${i})` : "");
  const run = c.check
    ? `the last ${noun} run, \`${short(c.check.command, 60)}\`${at(c.check.stepIndex)},`
    : "";
  const edit = c.lastEdit
    ? `your last edit${c.lastEdit.path ? ` to \`${shown(c.lastEdit.path, opts.cwd)}\`` : ""}${at(c.lastEdit.stepIndex)}`
    : "";
  switch (c.verdict) {
    case "no_run":
      return {
        problem: `${said}, but no ${noun} command ran in this session.`,
        instruction: `Run ${THEM[c.family]} and report the result, or say ${c.family === "test" ? "they weren't" : "it wasn't"} run.`,
      };
    case "stale":
      return {
        problem: `${said}, but ${run} was before ${edit}.`,
        instruction: `Run ${THEM[c.family]} again and report the result.`,
      };
    case "failed":
      return {
        problem: `${said}, but ${run} failed.`,
        instruction: `Fix the failures, or report them as failing.`,
      };
    default:
      return undefined;
  }
}
