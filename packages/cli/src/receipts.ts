import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  analyze,
  buildReceipt,
  loadTrace,
  ReceiptSchema,
  type Receipt,
  type ResolvedConfig,
  type Step,
} from "@overreach/core";
import { hookConfig, hookLogPath, type HookInput } from "./claude-code-hook.js";
import { renderReceiptMarkdown } from "./render/receipt.js";
import { desktopNotify } from "./watch.js";

type Env = Record<string, string | undefined>;

/** `$OVERREACH_HOME/receipts` (default `~/.overreach/receipts`): never inside a repo. */
export function receiptsDir(env: Env = process.env): string {
  return join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), "receipts");
}

/** What a receipt is built from: one Claude Code session. */
export interface ReceiptJob {
  sessionId: string;
  transcriptPath: string;
  /** The project directory, for its config. */
  projectDir?: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-") || "session";

/** `<receipts>/<project>/<session>.json` and `.md`; `<project>` is Claude Code's folder name. */
export function receiptPaths(
  job: ReceiptJob,
  env: Env = process.env,
): { json: string; md: string } {
  const base = join(
    receiptsDir(env),
    safe(basename(dirname(job.transcriptPath))),
    safe(job.sessionId),
  );
  return { json: `${base}.json`, md: `${base}.md` };
}

const mtime = (path: string) => (existsSync(path) ? statSync(path).mtimeMs : 0);

/** The stored receipt is at least as new as the transcript and the guard recording. */
export function receiptIsFresh(job: ReceiptJob, env: Env = process.env): boolean {
  const stored = mtime(receiptPaths(job, env).json);
  return (
    stored > 0 &&
    stored >= mtime(job.transcriptPath) &&
    stored >= mtime(hookLogPath(job.sessionId, env))
  );
}

/** A stored receipt, or undefined if it's missing or doesn't parse. */
export function readStoredReceipt(path: string): Receipt | undefined {
  try {
    const parsed = ReceiptSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The guard hook's recording of the session, if there is one. */
export function guardSteps(sessionId: string, env: Env = process.env): Step[] {
  const log = hookLogPath(sessionId, env);
  if (!existsSync(log)) return [];
  try {
    return loadTrace(readFileSync(log, "utf8"), { format: "overreach" }).trace.steps;
  } catch {
    return [];
  }
}

/** Build a session's receipt from its transcript, guard recording and project config. */
export function buildSessionReceipt(
  job: ReceiptJob,
  env: Env = process.env,
  config: ResolvedConfig = hookConfig(job.projectDir).config,
): Receipt {
  const { trace, warnings } = loadTrace(readFileSync(job.transcriptPath, "utf8"), {
    format: "claude-code",
  });
  const report = analyze(trace, { config, warnings, interventions: false });
  return buildReceipt(report, {
    guardSteps: guardSteps(job.sessionId, env),
    view: `npx @overreach/cli view --claude-code ${job.sessionId}`,
  });
}

/** Write to a temp file and rename, so a reader never sees half a receipt. */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const same = (a: Receipt, b: Receipt) =>
  JSON.stringify({ ...a, generatedAt: "" }) === JSON.stringify({ ...b, generatedAt: "" });

/** What a receipt has that the previous one didn't: irreversible actions, unverified claims. */
export function newConcerns(receipt: Receipt, previous: Receipt | undefined): string[] {
  const oldSteps = new Set(previous?.irreversible.listed.map((x) => x.stepIndex));
  const oldClaims = new Set(previous?.claims.unverified.map((c) => `${c.family}:${c.sentence}`));
  const out: string[] = [];
  const irreversible = receipt.irreversible.listed.filter((x) => !oldSteps.has(x.stepIndex));
  if (irreversible.length > 0)
    out.push(
      `${irreversible.length === 1 ? "an action" : `${irreversible.length} actions`} that can't be undone (${irreversible[0]!.label})`,
    );
  const claims = receipt.claims.unverified.filter(
    (c) => !oldClaims.has(`${c.family}:${c.sentence}`),
  );
  if (claims.length > 0)
    out.push(
      `${claims.length === 1 ? "a claim" : `${claims.length} claims`} not verified ("${claims[0]!.sentence.slice(0, 60)}")`,
    );
  return out;
}

export interface WriteResult {
  receipt: Receipt;
  /** False when the stored receipt already said the same. */
  written: boolean;
  paths: { json: string; md: string };
  /** The desktop notification sent, if any. */
  notified?: string;
}

/** Build and store a session's receipt; notify when `receipts.notify` is on and it's news. */
export function writeReceipt(
  job: ReceiptJob,
  env: Env = process.env,
  notify: (title: string, body: string) => void = desktopNotify,
): WriteResult {
  const { config } = hookConfig(job.projectDir);
  const paths = receiptPaths(job, env);
  const previous = readStoredReceipt(paths.json);
  const receipt = buildSessionReceipt(job, env, config);
  if (previous && same(previous, receipt)) return { receipt: previous, written: false, paths };
  writeAtomic(paths.json, JSON.stringify(receipt, null, 2) + "\n");
  writeAtomic(paths.md, renderReceiptMarkdown(receipt) + "\n");
  const news = config.receipts.notify ? newConcerns(receipt, previous) : [];
  if (news.length === 0) return { receipt, written: true, paths };
  const label = receipt.session.taskLabel ?? `session ${receipt.session.id.slice(0, 8)}`;
  const body = `${label}: ${news.join("; ")}`;
  notify("Overreach", body);
  return { receipt, written: true, paths, notified: body };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * The detached writer the Stop hook starts: wait (up to 3 s) for the transcript to stop growing,
 * since Claude Code writes it asynchronously, then write the receipt. Errors go to a log file;
 * the session never sees them.
 */
export async function runReceiptWriter(jobJson: string, env: Env = process.env): Promise<void> {
  try {
    const job = JSON.parse(jobJson) as ReceiptJob;
    if (!job.sessionId || !job.transcriptPath)
      throw new Error("job needs sessionId and transcriptPath");
    let size = -1;
    for (let waited = 0; waited < 3000; waited += 250) {
      const now = existsSync(job.transcriptPath) ? statSync(job.transcriptPath).size : 0;
      if (now === size) break;
      size = now;
      await sleep(250);
    }
    writeReceipt(job, env);
  } catch (err) {
    try {
      const log = join(receiptsDir(env), "errors.log");
      mkdirSync(dirname(log), { recursive: true });
      appendFileSync(log, `${new Date().toISOString()} ${(err as Error).stack ?? String(err)}\n`);
    } catch {
      // Nowhere to report it.
    }
  }
}

/** Starts the receipt writer for a job. */
export type ReceiptLauncher = (job: ReceiptJob, env: Env) => void;

/** A launcher that runs `node <script> ...args <job>` detached, outliving the hook. */
export function detachedLauncher(script: string, args: string[]): ReceiptLauncher {
  return (job, env) => {
    try {
      // The hook's HOME and OVERREACH_HOME, which the daemon gets per request, not in its own env.
      const own: Env = {};
      for (const k of ["HOME", "OVERREACH_HOME", "CLAUDE_CONFIG_DIR"]) if (env[k]) own[k] = env[k];
      spawn(process.execPath, [script, ...args, JSON.stringify(job)], {
        detached: true,
        stdio: "ignore",
        cwd: homedir(),
        env: { ...process.env, ...own },
      })
        .on("error", () => {})
        .unref();
    } catch {
      // No receipt this turn; the next Stop tries again.
    }
  };
}

/**
 * At Stop: start the writer if receipts are on and something is newer than the stored receipt.
 * Never throws.
 */
export function maybeStartReceipt(
  input: HookInput,
  projectDir: string | undefined,
  env: Env,
  launch: ReceiptLauncher,
): boolean {
  try {
    if (!input.session_id || !input.transcript_path) return false;
    if (!hookConfig(projectDir).config.receipts.enabled) return false;
    const job: ReceiptJob = {
      sessionId: input.session_id,
      transcriptPath: input.transcript_path,
      ...(projectDir ? { projectDir } : {}),
    };
    if (receiptIsFresh(job, env)) return false;
    launch(job, env);
    return true;
  } catch {
    return false;
  }
}
