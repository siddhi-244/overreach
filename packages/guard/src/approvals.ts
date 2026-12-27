import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

/** How long an approval stays good once asked for: an answer after this is refused. */
export const APPROVAL_TTL_MS = 10 * 60_000;

/**
 * One question Overreach asked a person. The answer counts only for this call (`callHash`), only
 * once, only before `expiresAt`, and (when it comes back from outside the process, like a webhook
 * reply) only if it carries `token`.
 */
export interface ApprovalTicket {
  id: string;
  /** 128 bits, hex. Sent with the question; a reply must echo it. */
  token: string;
  callHash: string;
  issuedAt: number;
  expiresAt: number;
}

/** What redeeming an answer found. Only `ok` lets the call run. */
export type Redeemed = "ok" | "forged" | "changed" | "expired" | "reused";

interface Entry {
  ticket: ApprovalTicket;
  used: boolean;
}

/** Compare secrets without leaking where they differ (hashing first evens out the lengths). */
export function sameSecret(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** The approvals one guard run has asked for. In memory: a restart forgets them, so they fail. */
export class ApprovalLedger {
  private readonly entries = new Map<string, Entry>();
  readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? APPROVAL_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  issue(callHash: string): ApprovalTicket {
    const now = this.now();
    // Forget what can no longer be redeemed: a later answer to it is unknown, so refused.
    for (const [id, e] of this.entries)
      if (e.ticket.expiresAt + this.ttlMs < now) this.entries.delete(id);
    const ticket: ApprovalTicket = {
      id: randomUUID(),
      token: randomBytes(16).toString("hex"),
      callHash,
      issuedAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.entries.set(ticket.id, { ticket, used: false });
    return ticket;
  }

  /**
   * Spend an approval on a call. The token is checked first, in constant time, so a forged reply
   * learns nothing else; then the call, expiry and single use. Any answer but `ok` is spent too.
   */
  redeem(id: string, answer: { token: unknown; callHash: string }): Redeemed {
    const entry = this.entries.get(id);
    if (!entry || typeof answer.token !== "string" || !sameSecret(answer.token, entry.ticket.token))
      return "forged";
    if (entry.used) return "reused";
    entry.used = true;
    if (answer.callHash !== entry.ticket.callHash) return "changed";
    if (this.now() > entry.ticket.expiresAt) return "expired";
    return "ok";
  }
}

/**
 * How a person answered. `accept` runs the call; `decline` and `cancel` (dismissed) are theirs;
 * `timeout`, `error`, and the ledger's `forged`, `changed`, `expired` and `reused` refuse it
 * without a usable answer.
 */
export type AskAnswer =
  | "accept"
  | "decline"
  | "cancel"
  | "timeout"
  | "error"
  | "forged"
  | "changed"
  | "expired"
  | "reused";

/** Where the question went: an MCP client's form, a webhook, the terminal, or a custom notifier. */
export type AskVia = "elicitation" | "webhook" | "terminal" | "notifier";

/** One question and its answer, as recorded (`meta.guard.asked`). */
export interface Asked {
  via: AskVia;
  answer: AskAnswer;
  /** The approval's id (`ApprovalTicket.id`). */
  id?: string;
  askedAt?: string;
  answeredAt?: string;
}

/** The answer's words, for the recording's approval detail. */
export const ANSWER_TEXT: Record<AskAnswer, string> = {
  accept: "approved",
  decline: "declined",
  cancel: "dismissed without an answer",
  timeout: "no answer in time",
  error: "the question couldn't be shown",
  forged: "the reply didn't carry this question's token",
  changed: "the approval was for different arguments",
  expired: "the approval expired",
  reused: "the approval was already used",
};

/** `accept`, `decline` and `cancel` are the person's own answers; the rest aren't anyone's. */
export function answeredByPerson(answer: AskAnswer): boolean {
  return answer === "accept" || answer === "decline" || answer === "cancel";
}
