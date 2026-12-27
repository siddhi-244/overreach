import { closeSync, openSync, readSync, writeSync } from "node:fs";
import {
  callHash,
  renderCardBox,
  type ApprovalCard,
  type GuardDecision,
  type PendingCall,
} from "@overreach/core";
import { ApprovalLedger, type Asked } from "./approvals.js";

export interface ConfirmRequest {
  call: PendingCall;
  decision: GuardDecision;
  /** The question the agent should have asked, from the intervention template. */
  ask?: string;
  /** What the person is shown: the same facts on every surface. */
  card?: ApprovalCard;
  /**
   * This question's approval: an answer from outside the process (a webhook reply) must echo
   * `token`, and counts once, for this call only, until `expiresAt`.
   */
  approval?: { id: string; token: string; callHash: string; expiresAt: string };
}

/**
 * A reply from outside the process. It must carry the question's `token`; `callHash`, if given,
 * must be the call's.
 */
export interface ApprovalReply {
  approved: boolean;
  token?: unknown;
  callHash?: unknown;
}

/**
 * Asks a person whether a `confirm` decision may proceed. `true` comes from inside the process
 * (the terminal, a custom notifier); a reply from outside it is an `ApprovalReply`. Anything but a
 * clear yes is no.
 */
export interface Notifier {
  /** Recorded as where the question went. Default `notifier`. */
  readonly via?: "webhook" | "terminal";
  confirm(req: ConfirmRequest): Promise<boolean | ApprovalReply>;
}

/**
 * Ask a notifier and spend the answer on the ledger: it counts once, for this call, before it
 * expires, and a reply from outside the process must echo the question's token. A notifier that
 * throws or rejects refuses the call rather than crash the agent's tool call.
 */
export async function confirmWith(
  notifier: Notifier,
  req: Omit<ConfirmRequest, "approval">,
  ledger: ApprovalLedger,
): Promise<Asked> {
  const hash = callHash(req.call.name, req.call.args);
  const ticket = ledger.issue(hash);
  const asked: Omit<Asked, "answer"> = {
    via: notifier.via ?? "notifier",
    id: ticket.id,
    askedAt: iso(ticket.issuedAt),
  };
  const done = (answer: Asked["answer"]): Asked => ({
    ...asked,
    answer,
    answeredAt: new Date().toISOString(),
  });
  let reply: boolean | ApprovalReply;
  try {
    reply = await notifier.confirm({
      ...req,
      approval: {
        id: ticket.id,
        token: ticket.token,
        callHash: hash,
        expiresAt: iso(ticket.expiresAt),
      },
    });
  } catch {
    return done("error");
  }
  if (reply === true) {
    // From inside the process: no token to check, but it still counts once and expires.
    const r = ledger.redeem(ticket.id, { token: ticket.token, callHash: hash });
    return done(r === "ok" ? "accept" : r);
  }
  if (typeof reply !== "object" || reply === null || reply.approved !== true)
    return done("decline");
  const r = ledger.redeem(ticket.id, {
    token: reply.token,
    callHash: typeof reply.callHash === "string" ? reply.callHash : hash,
  });
  return done(r === "ok" ? "accept" : r);
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Ask a notifier once, outside a guard run: true only for an accepted answer. */
export async function askNotifier(notifier: Notifier, req: ConfirmRequest): Promise<boolean> {
  return (await confirmWith(notifier, req, new ApprovalLedger())).answer === "accept";
}

/**
 * Ask on the controlling terminal (`/dev/tty`), so it works even when the agent owns stdin and
 * stdout. No terminal, or anything but "y"/"yes", means no.
 */
export function terminalNotifier(opts: { tty?: string } = {}): Notifier {
  return {
    via: "terminal",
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
 * POST the request to a webhook and wait for `{"approved": true, "token": "<approval.token>"}`.
 * Times out (default 60 s) to no. The body carries the call, the decision's reason and findings,
 * the question to ask, the approval card (`card`: what a person should be shown), and `approval`
 * (`id`, `token`, `callHash`, `expiresAt`). A reply without this request's token is refused.
 */
export function webhookNotifier(
  url: string,
  opts: { timeoutMs?: number; headers?: Record<string, string> } = {},
): Notifier {
  return {
    via: "webhook",
    async confirm({ call, decision, ask, card, approval }) {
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
            ...(approval ? { approval } : {}),
          }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
        });
        if (!res.ok) return false;
        const body = (await res.json()) as {
          approved?: unknown;
          token?: unknown;
          callHash?: unknown;
        };
        if (typeof body !== "object" || body === null) return false;
        return {
          approved: body.approved === true,
          ...("token" in body ? { token: body.token } : {}),
          ...("callHash" in body ? { callHash: body.callHash } : {}),
        };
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
