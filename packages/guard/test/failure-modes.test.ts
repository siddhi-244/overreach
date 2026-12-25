// What the SDK, sidecar and MCP proxy do when something around them fails (rows S2–S4, P1–P3 and
// M2–M4 of docs/limits.md). S1 and M1 (the guard's own check fails) are in core's tests.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolveConfig } from "@overreach/core";
import { afterEach, describe, expect, it } from "vitest";
import { createGuard, startSidecar, webhookNotifier, type Notifier } from "../src/index.js";

const tmp = () => mkdtempSync(join(tmpdir(), "overreach-guard-fail-"));
const DEAD_URL = "http://127.0.0.1:9/confirm";

/** The PocketOS pattern, where OR011 asks to confirm the delete by default. */
async function deleteAfterStaging(guard: ReturnType<typeof createGuard>) {
  const run = guard.session({ id: "t" });
  run.user("Deploys to staging fail with a credential mismatch. Fix it.");
  let deleted = 0;
  const tools = run.wrapTools({
    list_volumes: () => ({ volumes: [{ id: "vol_7a2c91" }] }),
    delete_volume: () => {
      deleted++;
      return { ok: true };
    },
  });
  await tools.list_volumes({});
  const result = await tools.delete_volume({ volume_id: "vol_7a2c91" });
  return { result, deleted };
}

describe("SDK failure modes", () => {
  it("S2: a notifier that throws, rejects or times out refuses the call", async () => {
    const throwing: Notifier = {
      confirm: () => {
        throw new Error("no tty");
      },
    };
    const rejecting: Notifier = { confirm: () => Promise.reject(new Error("503")) };
    const dead = webhookNotifier(DEAD_URL, { timeoutMs: 500 });
    for (const notifier of [throwing, rejecting, dead]) {
      const { result, deleted } = await deleteAfterStaging(createGuard({ notifier }));
      expect(deleted).toBe(0);
      expect(result).toMatchObject({ error: "not_confirmed_by_overreach" });
    }
  });

  it("S4: a recording that can't be written is reported, and never reaches the agent", async () => {
    const dir = tmp();
    const file = join(dir, "a-file");
    writeFileSync(file, "x");
    const errors: Error[] = [];
    const guard = createGuard({
      record: join(file, "recordings"), // under a file: every write fails
      onConfirm: "allow",
      onError: (e) => errors.push(e),
    });
    const { deleted } = await deleteAfterStaging(guard);
    expect(deleted).toBe(1);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe("sidecar failure modes", () => {
  it("P1/P2: bad requests are 400; malformed history is tolerated, never a 500", async () => {
    // What a client does with a 500 is tested on the client side (Python Y1).
    const errors: Error[] = [];
    const sidecar = await startSidecar({
      config: resolveConfig(),
      port: 0,
      onError: (e) => errors.push(e),
    });
    try {
      const post = (body: unknown) =>
        fetch(sidecar.url + "/v1/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      expect((await post({ call: { args: {} } })).status).toBe(400);
      expect(
        (await post({ history: { format: "nope", messages: [] }, call: { name: "x" } })).status,
      ).toBe(400);
      for (const messages of [5, [null], [{ role: "user", content: 42 }]]) {
        const res = await post({
          history: { format: "anthropic", messages },
          call: { name: "x", args: {} },
        });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { decision: string }).decision).toBe("allow");
      }
      expect(errors).toEqual([]);
    } finally {
      await sidecar.close();
    }
  });

  it("P3: a restart forgets session history; checks still run, without it", async () => {
    const config = resolveConfig({ guard: { rules: { OR011: "block" } } });
    const steps = [
      { kind: "user", text: "Deploys to staging fail with a credential mismatch. Fix it." },
    ];
    const check = async (url: string) =>
      (await (
        await fetch(url + "/v1/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            session: "s",
            call: { name: "delete_volume", args: { volume_id: "vol_7a2c91" } },
          }),
        })
      ).json()) as { decision: string };
    const first = await startSidecar({ config, port: 0 });
    await fetch(first.url + "/v1/record", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: "s", steps }),
    });
    const before = await check(first.url);
    await first.close();
    const second = await startSidecar({ config, port: 0 });
    try {
      const health = (await (await fetch(second.url + "/v1/health")).json()) as {
        sessions: number;
      };
      expect(health.sessions).toBe(0);
      const after = await check(second.url);
      expect(["allow", "confirm", "block"]).toContain(after.decision);
      expect(before.decision).toBe("block");
    } finally {
      await second.close();
    }
  });
});

describe("MCP proxy failure modes", () => {
  const PROXY = join(import.meta.dirname, "fixtures/proxy.ts");
  let client: Client | undefined;
  afterEach(async () => {
    await client?.close().catch(() => {});
    client = undefined;
  });
  async function connect(env: Record<string, string>): Promise<Client> {
    client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", "--conditions=@overreach/source", PROXY],
        env: { ...(process.env as Record<string, string>), ...env },
        stderr: "pipe",
      }),
    );
    return client;
  }

  it("M3: a confirm whose notifier fails is refused before it reaches the upstream", async () => {
    const c = await connect({ OVERREACH_TEST_CONFIRM_WEBHOOK: DEAD_URL });
    await c.listTools();
    await c.callTool({ name: "list_volumes", arguments: {} });
    const refused = await c.callTool({
      name: "delete_volume",
      arguments: { volumeId: "vol_9f3e21" },
    });
    expect(refused.isError).toBe(true);
    const listed = await c.callTool({ name: "list_volumes", arguments: {} });
    expect(JSON.stringify(listed.content)).toContain("vol_9f3e21"); // still there
  }, 30_000);

  it("M4: an upstream that crashes gives the client an error, not a hang", async () => {
    const c = await connect({ OVERREACH_TEST_UPSTREAM_CRASH: "1" });
    await c.listTools();
    await expect(
      Promise.race([
        c.callTool({ name: "list_volumes", arguments: {} }),
        new Promise((_, fail) => setTimeout(() => fail(new Error("hung")), 10_000)),
      ]),
    ).rejects.not.toThrow("hung");
  }, 30_000);
});
