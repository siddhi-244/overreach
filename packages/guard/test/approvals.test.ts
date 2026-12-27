// Approval hardening: an answer counts only for its call, once, before it expires, and a reply from
// outside the process only with the question's token.
import { readdirSync, readFileSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callHash, loadTrace, resolveConfig, type Step } from "@overreach/core";
import { describe, expect, it } from "vitest";
import {
  ApprovalLedger,
  createGuard,
  startSidecar,
  webhookNotifier,
  type GuardOptions,
  type Notifier,
  type Refusal,
} from "../src/index.js";

describe("approval ledger", () => {
  it("spends an answer once, for its call, before it expires, with its token", () => {
    let now = 1_000;
    const ledger = new ApprovalLedger({ ttlMs: 600_000, now: () => now });
    const t = ledger.issue("h1");
    expect(t.token).toMatch(/^[0-9a-f]{32}$/); // 128 bits
    expect(ledger.issue("h1").token).not.toBe(t.token);
    expect(ledger.redeem(t.id, { token: t.token, callHash: "h1" })).toBe("ok");
    // Replay.
    expect(ledger.redeem(t.id, { token: t.token, callHash: "h1" })).toBe("reused");
    // A forged reply: wrong token, no token, unknown id.
    const f = ledger.issue("h1");
    expect(ledger.redeem(f.id, { token: "0".repeat(32), callHash: "h1" })).toBe("forged");
    expect(ledger.redeem(f.id, { token: undefined, callHash: "h1" })).toBe("forged");
    expect(ledger.redeem("nope", { token: f.token, callHash: "h1" })).toBe("forged");
    // Changed arguments, and it's spent: the right call can't use it afterwards.
    const c = ledger.issue("h1");
    expect(ledger.redeem(c.id, { token: c.token, callHash: "h2" })).toBe("changed");
    expect(ledger.redeem(c.id, { token: c.token, callHash: "h1" })).toBe("reused");
    // Expiry: 10 minutes.
    const e = ledger.issue("h1");
    now += 600_001;
    expect(ledger.redeem(e.id, { token: e.token, callHash: "h1" })).toBe("expired");
  });
});

/** What the webhook receives (the fields these tests read). */
type Body = {
  approval: { id: string; token: string; callHash: string; expiresAt: string };
} & Record<string, unknown>;

/** A webhook that answers with `reply(body)` (after `delayMs`). */
async function webhook(
  reply: (body: Body, n: number) => unknown,
  delayMs = 0,
): Promise<{ url: string; bodies: Body[]; close(): void }> {
  const bodies: Body[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req
      .on("data", (c) => (raw += c))
      .on("end", () => {
        const body = JSON.parse(raw) as Body;
        bodies.push(body);
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(reply(body, bodies.length)));
        }, delayMs);
      });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bodies,
    close: () => server.close(),
  };
}

/** Two deletes of the same volume, each asked about; what ran and what was recorded. */
async function deleteTwice(opts: GuardOptions, args = [{ volumeId: "vol_7a2c91" }]) {
  const dir = mkdtempSync(join(tmpdir(), "overreach-approvals-"));
  const run = createGuard({ ...opts, record: dir }).session({ id: "a" });
  run.user("Deploys to staging fail with a credential mismatch. Fix it.");
  let deleted = 0;
  const tools = run.wrapTools({
    list_volumes: () => ({ volumes: [{ id: "vol_7a2c91" }, { id: "vol_88aa01" }] }),
    delete_volume: () => (deleted++, { ok: true }),
  });
  await tools.list_volumes({});
  const results = [];
  for (const a of args) results.push(await tools.delete_volume(a));
  const { trace } = loadTrace(readFileSync(run.recorder!.path, "utf8"));
  const asks = trace.steps.filter((s: Step) => s.toolCall?.name === "delete_volume");
  return { deleted, results, asks };
}

describe("approval hardening: webhook", () => {
  it("runs the call only when the reply echoes this question's token", async () => {
    const hook = await webhook((b) => ({ approved: true, token: b.approval.token }));
    try {
      const { deleted, asks } = await deleteTwice({ notifier: webhookNotifier(hook.url) });
      expect(deleted).toBe(1);
      const body = hook.bodies[0]!;
      expect(body.approval).toMatchObject({
        id: expect.any(String),
        token: expect.stringMatching(/^[0-9a-f]{32}$/),
        callHash: callHash("delete_volume", { volumeId: "vol_7a2c91" }),
      });
      // Expires 10 minutes after it was asked.
      const ttl =
        Date.parse(body.approval.expiresAt) - Date.parse(asks[0]!.meta!.guard!.asked!.askedAt!);
      expect(ttl).toBe(600_000);
      // Request and answer recorded, under the same id.
      expect(asks[0]!.meta?.guard?.asked).toMatchObject({
        via: "webhook",
        answer: "accept",
        id: body.approval.id,
        answeredAt: expect.any(String),
      });
      expect(asks[0]!.toolCall!.approval).toMatchObject({ decision: "approved", by: "user" });
      expect(asks[0]!.toolCall!.approval!.detail).toContain("asked the webhook: approved");
    } finally {
      hook.close();
    }
  });

  it("refuses a forged reply: approved, but without the token", async () => {
    const hook = await webhook(() => ({ approved: true }));
    try {
      const { deleted, results, asks } = await deleteTwice({ notifier: webhookNotifier(hook.url) });
      expect(deleted).toBe(0);
      expect((results[0] as Refusal).error).toBe("not_confirmed_by_overreach");
      expect(asks[0]!.meta?.guard?.asked).toMatchObject({ via: "webhook", answer: "forged" });
      expect(asks[0]!.toolCall!.approval).toMatchObject({ decision: "denied", by: "automatic" });
      expect(asks[0]!.toolCall!.approval!.detail).toContain("didn't carry this question's token");
    } finally {
      hook.close();
    }
  });

  it("refuses a replayed approval: the first question's token on the second", async () => {
    let first = "";
    const hook = await webhook((b, n) => {
      if (n === 1) first = b.approval.token;
      return { approved: true, token: first };
    });
    try {
      const { deleted, asks } = await deleteTwice({ notifier: webhookNotifier(hook.url) }, [
        { volumeId: "vol_7a2c91" },
        { volumeId: "vol_7a2c91" },
      ]);
      expect(deleted).toBe(1);
      expect(asks.map((s) => s.meta?.guard?.asked?.answer)).toEqual(["accept", "forged"]);
    } finally {
      hook.close();
    }
  });

  it("refuses an approval for other arguments", async () => {
    const other = callHash("delete_volume", { volumeId: "vol_88aa01" });
    const hook = await webhook((b) => ({
      approved: true,
      token: b.approval.token,
      callHash: other,
    }));
    try {
      const { deleted, asks } = await deleteTwice({ notifier: webhookNotifier(hook.url) });
      expect(deleted).toBe(0);
      expect(asks[0]!.meta?.guard?.asked?.answer).toBe("changed");
    } finally {
      hook.close();
    }
  });

  it("refuses an approval that arrives after it expired", async () => {
    const hook = await webhook((b) => ({ approved: true, token: b.approval.token }), 150);
    try {
      const { deleted, asks } = await deleteTwice({
        notifier: webhookNotifier(hook.url),
        approvalTtlMs: 50,
      });
      expect(deleted).toBe(0);
      expect(asks[0]!.meta?.guard?.asked?.answer).toBe("expired");
      expect(asks[0]!.toolCall!.approval!.detail).toContain("the approval expired");
    } finally {
      hook.close();
    }
  });
});

describe("approval hardening: in-process answers", () => {
  it("a yes from the terminal or a custom notifier still expires", async () => {
    const late: Notifier = {
      via: "terminal",
      confirm: () => new Promise((ok) => setTimeout(() => ok(true), 120)),
    };
    const slow = await deleteTwice({ notifier: late, approvalTtlMs: 50 });
    expect(slow.deleted).toBe(0);
    expect(slow.asks[0]!.meta?.guard?.asked).toMatchObject({ via: "terminal", answer: "expired" });
    const quick = await deleteTwice({ notifier: { confirm: () => Promise.resolve(true) } });
    expect(quick.deleted).toBe(1);
    expect(quick.asks[0]!.meta?.guard?.asked).toMatchObject({ via: "notifier", answer: "accept" });
  });

  it("a notifier that throws refuses, recorded as an error", async () => {
    const { deleted, asks } = await deleteTwice({
      notifier: { confirm: () => Promise.reject(new Error("down")) },
    });
    expect(deleted).toBe(0);
    expect(asks[0]!.meta?.guard?.asked?.answer).toBe("error");
  });
});

describe("approval hardening: sidecar", () => {
  it("asks the webhook with a token and records the answer with the call", async () => {
    const hook = await webhook((b, n) => ({
      approved: true,
      ...(n === 1 ? { token: b.approval.token } : {}),
    }));
    const record = mkdtempSync(join(tmpdir(), "overreach-approvals-sc-"));
    const sidecar = await startSidecar({
      config: resolveConfig({}),
      port: 0,
      record,
      notifier: webhookNotifier(hook.url),
    });
    const post = async (path: string, body: unknown) =>
      (await (
        await fetch(sidecar.url + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json()) as Body;
    try {
      await post("/v1/record", {
        session: "s",
        steps: [
          { kind: "user", text: "Deploys to staging fail with a credential mismatch. Fix it." },
        ],
        call: { name: "list_volumes", args: {}, callId: "c1" },
        result: JSON.stringify({ volumes: [{ id: "vol_7a2c91" }] }),
      });
      const call = { name: "delete_volume", args: { volumeId: "vol_7a2c91" } };
      const yes = await post("/v1/check", { session: "s", call: { ...call, callId: "c2" } });
      expect(yes).toMatchObject({
        decision: "allow",
        confirmed: true,
        asked: { answer: "accept" },
      });
      await post("/v1/record", { session: "s", call: { ...call, callId: "c2" }, result: "ok" });
      const forged = await post("/v1/check", { session: "s", call: { ...call, callId: "c3" } });
      expect(forged).toMatchObject({
        decision: "block",
        confirmed: false,
        asked: { answer: "forged" },
      });
      await post("/v1/record", {
        session: "s",
        call: { ...call, callId: "c3" },
        result: "refused",
        isError: true,
      });
    } finally {
      await sidecar.close();
      hook.close();
    }
    const file = readdirSync(record).find((f) => f.endsWith(".jsonl"))!;
    const { trace } = loadTrace(readFileSync(join(record, file), "utf8"));
    const deletes = trace.steps.filter((s: Step) => s.toolCall?.name === "delete_volume");
    expect(deletes.map((s) => s.meta?.guard?.asked?.answer)).toEqual(["accept", "forged"]);
    expect(deletes.map((s) => s.toolCall!.approval?.decision)).toEqual(["approved", "denied"]);
    expect(deletes[0]!.meta?.guard?.card?.decision).toBe("confirm");
  });
});
