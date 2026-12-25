import type { Receipt } from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import {
  findClaudeSession,
  parseSince,
  recordedCwd,
  selectClaudeSessions,
  type ClaudeSession,
} from "../claude-code.js";
import { CliError } from "../io.js";
import {
  readStoredReceipt,
  receiptIsFresh,
  receiptPaths,
  writeReceipt,
  type ReceiptJob,
} from "../receipts.js";
import { renderReceiptMarkdown, renderReceiptText } from "../render/receipt.js";
import { oneLine, type Colors } from "../render/style.js";

type Env = Record<string, string | undefined>;

function jobFor(s: ClaudeSession): ReceiptJob {
  const projectDir = recordedCwd(s.path);
  return { sessionId: s.sessionId, transcriptPath: s.path, ...(projectDir ? { projectDir } : {}) };
}

/** The stored receipt if it's current, else one built now (and stored). No notifications. */
function receiptFor(s: ClaudeSession, env: Env): { receipt: Receipt; built: boolean } {
  const job = jobFor(s);
  if (receiptIsFresh(job, env)) {
    const stored = readStoredReceipt(receiptPaths(job, env).json);
    if (stored) return { receipt: stored, built: false };
  }
  return { receipt: writeReceipt(job, env, () => {}).receipt, built: true };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One line per session: when, which, what to look at, what changed. */
export function receiptLine(r: Receipt, c: Colors, when: number): string {
  const d = new Date(r.session.endedAt ?? when);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const flags = [
    r.irreversible.listed.length
      ? c.red(`⚠ ${plural(r.irreversible.listed.length, "action")} can't be undone`)
      : "",
    r.claims.unverified.length
      ? c.yellow(`⚠ ${plural(r.claims.unverified.length, "unverified claim")}`)
      : "",
    r.guard.blocked ? `guard blocked ${r.guard.blocked}` : "",
    r.guard.asked ? `guard asked ${r.guard.asked}` : "",
  ].filter(Boolean);
  const ch = r.changed;
  const changed = [
    ch.files.count ? plural(ch.files.count, "file") : "",
    ch.commits.length ? plural(ch.commits.length, "commit") : "",
    ch.pushes.length ? plural(ch.pushes.length, "push", "pushes") : "",
    ch.external.length ? plural(ch.external.length, "external call") : "",
  ].filter(Boolean);
  const label = r.session.taskLabel ? ` ${oneLine(r.session.taskLabel, 50)}` : "";
  return [
    `${c.dim(stamp)}  ${r.session.id.slice(0, 8)}${label}`,
    [...flags, changed.length ? c.dim(changed.join(", ")) : c.dim("no changes")].join(" · "),
  ].join("  ");
}

export function registerReceipt(program: Command, ctx: Context): void {
  program
    .command("receipt")
    .description(
      "what a Claude Code session did: what can't be undone, what changed, claims not verified, the guard's asks",
    )
    .argument("[target]", "a session id (or prefix), or `last` (default: the latest session here)")
    .option("--session <id>", "with `last`: the session asking, which is skipped")
    .option("--json", "print the receipt as JSON (schemas/receipt.schema.json)")
    .option("--markdown", "print the receipt as Markdown")
    .action(
      (
        target: string | undefined,
        opts: { session?: string; json?: boolean; markdown?: boolean },
      ) => {
        const { io, c } = ctx;
        const env = io.env ?? process.env;
        const spec = !target || target === "last" ? "latest" : target;
        const { session, note } = findClaudeSession(
          spec,
          io.cwd,
          env,
          target === "last" ? opts.session : undefined,
        );
        if (note) io.stderr(c.dim(`${note}\n`));
        const { receipt } = receiptFor(session, env);
        io.stdout(
          (opts.json
            ? JSON.stringify(receipt, null, 2)
            : opts.markdown
              ? renderReceiptMarkdown(receipt)
              : renderReceiptText(receipt, c)) + "\n",
        );
      },
    );

  program
    .command("receipts")
    .description(
      "one line per Claude Code session, newest first, flagging what can't be undone and unverified claims",
    )
    .option(
      "--since <when>",
      "only sessions active since: 7d, 12h, today, yesterday or a date",
      "7d",
    )
    .option("--all-projects", "every project's sessions, not only this directory's")
    .option("--json", "print the receipts as JSON")
    .action((opts: { since: string; allProjects?: boolean; json?: boolean }) => {
      const { io, c } = ctx;
      const env = io.env ?? process.env;
      const sessions = selectClaudeSessions({
        cwd: io.cwd,
        env,
        since: parseSince(opts.since),
        ...(opts.allProjects ? { allProjects: true } : {}),
      });
      const stale = sessions.filter((s) => !receiptIsFresh(jobFor(s), env)).length;
      if (stale > 0 && !opts.json) io.stderr(c.dim(`Building ${plural(stale, "receipt")}…\n`));
      const ended = (r: Receipt, s: ClaudeSession) =>
        r.session.endedAt ? Date.parse(r.session.endedAt) : s.mtimeMs;
      // Newest first by when the session ended (a transcript's mtime moves when it's reopened).
      const rows = sessions
        .map((s) => ({ s, ...receiptFor(s, env) }))
        .sort((a, b) => ended(b.receipt, b.s) - ended(a.receipt, a.s));
      if (opts.json) {
        io.stdout(
          JSON.stringify(
            rows.map(({ s, receipt }) => ({
              project: s.project,
              path: receiptPaths(jobFor(s), env).json,
              receipt,
            })),
            null,
            2,
          ) + "\n",
        );
        return;
      }
      if (rows.length === 0)
        throw new CliError(`No Claude Code sessions since ${opts.since}. Try --since 30d.`);
      for (const { s, receipt } of rows) io.stdout(receiptLine(receipt, c, s.mtimeMs) + "\n");
      const flagged = rows.filter(
        ({ receipt: r }) => r.irreversible.listed.length > 0 || r.claims.unverified.length > 0,
      );
      io.stdout(
        c.dim(
          `\n${plural(rows.length, "session")}, ${flagged.length} flagged. Details: overreach receipt <id>\n`,
        ),
      );
    });
}
