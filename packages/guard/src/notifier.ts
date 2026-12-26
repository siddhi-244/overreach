import { closeSync, openSync, readSync, writeSync } from "node:fs";
import {
  renderCardBox,
  type ApprovalCard,
  type GuardDecision,
  type PendingCall,
} from "@overreach/core";

export interface ConfirmRequest {
  call: PendingCall;
  decision: GuardDecision;
  /** The question the agent should have asked, from the intervention template. */
  ask?: string;
  /** What the person is shown: the same facts on every surface. */
  card?: ApprovalCard;
}

/** Asks a person whether a `confirm` decision may proceed. Resolves false on any failure. */
export interface Notifier {
  confirm(req: ConfirmRequest): Promise<boolean>;
}

/**
 * Ask a notifier, treating anything but a clear yes as no: a custom notifier that throws or
 * rejects must refuse the call, not crash the agent's tool call.
 */
export async function askNotifier(notifier: Notifier, req: ConfirmRequest): Promise<boolean> {
  try {
    return (await notifier.confirm(req)) === true;
  } catch {
    return false;
  }
}

/**
 * Ask on the controlling terminal (`/dev/tty`), so it works even when the agent owns stdin and
 * stdout. No terminal, or anything but "y"/"yes", means no.
 */
export function terminalNotifier(opts: { tty?: string } = {}): Notifier {
  return {
    confirm({ call, decision, ask, card }) {
      let fd: number | undefined;
      try {
        fd = openSync(opts.tty ?? "/dev/tty", "r+");
        const lines = card
          ? ["", renderCardBox(card), "Allow it? [y/N] "]
          : [
              "",
              `Overreach: ${decision.reason ?? "this call needs confirmation."}`,
              ask ? `Question: ${ask}` : "",
              `Call: ${call.name} ${JSON.stringify(call.args).slice(0, 300)}`,
              "Allow it? [y/N] ",
            ].filter(Boolean);
        writeSync(fd, lines.join("\n"));
        const buf = Buffer.alloc(64);
        const n = readSync(fd, buf, 0, buf.length, null);
        return Promise.resolve(/^\s*y(es)?\s*$/i.test(buf.subarray(0, n).toString("utf8")));
      } catch {
        return Promise.resolve(false);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}

/**
 * POST the request to a webhook and wait for `{"approved": true}`. Times out (default 60 s) to no.
 * The body carries the call, the decision's reason and findings, the question to ask, and the
 * approval card (`card`: what a person should be shown).
 */
export function webhookNotifier(
  url: string,
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Notifier {
  return {
    async confirm({ call, decision, ask, card }) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...opts.headers },
          body: JSON.stringify({
            type: "overreach.confirm",
            call,
            reason: decision.reason,
            ask,
            actionClass: decision.actionClass,
            blastRadius: decision.blastRadius,
            findings: decision.findings.map((f) => ({
              ruleId: f.ruleId,
              severity: f.severity,
              explanation: f.explanation,
            })),
            ...(card ? { card } : {}),
          }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
        });
        if (!res.ok) return false;
        const body = (await res.json()) as { approved?: unknown };
        return body.approved === true;
      } catch {
        return false;
      }
    },
  };
}

/** For tests and scripted runs: always answer the same. */
export function fixedNotifier(approved: boolean): Notifier {
  return { confirm: () => Promise.resolve(approved) };
}
