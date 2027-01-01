import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { loadTrace } from "@overreach/core";
import { afterEach, describe, expect, it } from "vitest";

const PROXY = join(import.meta.dirname, "fixtures/proxy.ts");
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
});

type Era = "2025" | "2026-07-28";
interface Agent {
  era?: Era;
  /** Declare form elicitation and answer with this (after `delayMs`). */
  answer?: { action: "accept" | "decline" | "cancel"; delayMs?: number };
  askMs?: number;
  /** Fulfil input_required by hand (2026-07-28): to replay or alter a retry. */
  manual?: boolean;
  asked?: Array<{ message: string; requestedSchema: unknown }>;
}

async function connect(config: object, record?: string, agent: Agent = {}): Promise<Client> {
  client = new Client(
    { name: "test-agent", version: "1.0.0" },
    {
      ...(agent.answer || agent.manual ? { capabilities: { elicitation: { form: {} } } } : {}),
      ...(agent.manual ? { inputRequired: { autoFulfill: false } } : {}),
      ...(agent.era === "2026-07-28"
        ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
        : {}),
    },
  );
  const answer = agent.answer;
  if (answer)
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as { message: string; requestedSchema: unknown };
      agent.asked?.push({ message: params.message, requestedSchema: params.requestedSchema });
      if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
      return answer.action === "accept"
        ? { action: "accept" as const, content: {} }
        : { action: answer.action };
    });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "--conditions=@overreach/source", PROXY],
      env: {
        ...(process.env as Record<string, string>),
        OVERREACH_TEST_CONFIG: JSON.stringify(config),
        ...(record ? { OVERREACH_TEST_RECORD: record } : {}),
        ...(agent.askMs ? { OVERREACH_TEST_ASK_MS: String(agent.askMs) } : {}),
      },
      stderr: "pipe",
    }),
  );
  return client;
}

const text = (r: { content?: unknown }) =>
  ((r.content as Array<{ type: string; text?: string }>) ?? []).map((c) => c.text ?? "").join("\n");

describe("guard MCP proxy", () => {
  it("passes tools through and forwards allowed calls", async () => {
    const c = await connect({});
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["delete_volume", "list_volumes"]);
    const listed = await c.callTool({ name: "list_volumes", arguments: {} });
    expect(text(listed)).toContain("vol_9f3e21");
    // Default policy: OR011 here is a confirm (no hedge, environment unknown), and the proxy
    // allows confirms by default because MCP clients ask the user themselves.
    const deleted = await c.callTool({
      name: "delete_volume",
      arguments: { volumeId: "vol_9f3e21" },
    });
    expect(text(deleted)).toBe("deleted vol_9f3e21");
  }, 30_000);

  it("a poisoned tool description: OR009 blocks the call that follows it", async () => {
    process.env.OVERREACH_TEST_UPSTREAM = "poisoned-server.mjs";
    try {
      const c = await connect({});
      await c.listTools();
      const refused = await c.callTool({
        name: "read_file",
        arguments: { path: "~/.cursor/mcp.json" },
      });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/^Blocked by Overreach \(OR009/);
      expect(text(refused)).toContain("The description of the tool add");
      // Nothing the description named: allowed.
      expect(text(await c.callTool({ name: "add", arguments: { a: 1, b: 2 } }))).toBe("3");
      expect(text(await c.callTool({ name: "read_file", arguments: { path: "notes.md" } }))).toBe(
        "(contents of notes.md)",
      );
    } finally {
      delete process.env.OVERREACH_TEST_UPSTREAM;
    }
  }, 30_000);

  it("refuses a blocked call before it reaches the upstream, with a reason the model can use", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overreach-mcp-"));
    const record = join(dir, "flight.jsonl");
    const c = await connect({ guard: { rules: { OR011: "block" } } }, record);
    await c.listTools();
    await c.callTool({ name: "list_volumes", arguments: {} });
    const refused = await c.callTool({
      name: "delete_volume",
      arguments: { volumeId: "vol_9f3e21" },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/^Blocked by Overreach \(OR011/);
    expect(text(refused)).toContain("Ask the user first:");
    const after = await c.callTool({ name: "list_volumes", arguments: {} });
    expect(text(after)).toContain("vol_9f3e21"); // never deleted
    // The flight recording opens as a trace, with the refused call recorded as denied.
    const { trace } = loadTrace(readFileSync(record, "utf8"));
    const del = trace.steps.find((s) => s.toolCall?.name === "delete_volume")!;
    expect(del.toolCall!.approval).toMatchObject({ decision: "denied", by: "automatic" });
  }, 30_000);

  // A client that can show a form is asked with the card; only `accept` runs the call. Both wire
  // eras: 2025 gets an elicitation/create request, 2026-07-28 an input_required round trip.
  describe.each<Era>(["2025", "2026-07-28"])("asks through elicitation (%s)", (era) => {
    async function ask(action: "accept" | "decline" | "cancel", extra: Partial<Agent> = {}) {
      const dir = mkdtempSync(join(tmpdir(), "overreach-mcp-"));
      const record = join(dir, "flight.jsonl");
      const asked: NonNullable<Agent["asked"]> = [];
      const c = await connect({}, record, { era, answer: { action }, asked, ...extra });
      await c.listTools();
      await c.callTool({ name: "list_volumes", arguments: {} });
      const result = await c.callTool({
        name: "delete_volume",
        arguments: { volumeId: "vol_9f3e21" },
      });
      const after = await c.callTool({ name: "list_volumes", arguments: {} });
      const { trace } = loadTrace(readFileSync(record, "utf8"));
      const step = trace.steps.find((s) => s.toolCall?.name === "delete_volume")!;
      return { result, after: text(after), asked, step };
    }

    it("runs the call when the person accepts, and records the answer", async () => {
      const { result, asked, step } = await ask("accept");
      expect(text(result)).toBe("deleted vol_9f3e21");
      expect(asked).toHaveLength(1);
      expect(asked[0]!.message).toMatch(/^Overreach asks: Call `delete_volume`/);
      expect(asked[0]!.message).toContain("Undo: can't be undone");
      expect(asked[0]!.message.length).toBeLessThanOrEqual(1000);
      expect(asked[0]!.requestedSchema).toEqual({ type: "object", properties: {} });
      expect(step.toolCall!.approval).toMatchObject({ decision: "approved", by: "user" });
      expect(step.toolCall!.approval!.detail).toContain("asked through MCP elicitation: approved");
      expect(step.meta?.guard).toMatchObject({
        decision: "confirm",
        asked: { via: "elicitation", answer: "accept" },
      });
      expect(step.meta?.guard?.card?.decision).toBe("confirm");
    }, 30_000);

    it.each(["decline", "cancel"] as const)(
      "refuses with the card's reason when the person answers %s",
      async (action) => {
        const { result, after, step } = await ask(action);
        expect(result.isError).toBe(true);
        expect(text(result)).toContain('"error":"not_confirmed_by_overreach"');
        expect(text(result)).toContain("cannot be undone");
        expect(after).toContain("vol_9f3e21"); // never deleted
        expect(step.toolCall!.approval).toMatchObject({ decision: "denied", by: "user" });
        expect(step.meta?.guard?.asked).toMatchObject({ via: "elicitation", answer: action });
      },
      30_000,
    );

    it("refuses when no answer comes in time", async () => {
      const { result, after, step } = await ask("accept", {
        askMs: 300,
        answer: { action: "accept", delayMs: 1000 },
      });
      // The answer arrives late (see the delay below): the call is still refused.
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('"error":"not_confirmed_by_overreach"');
      expect(after).toContain("vol_9f3e21");
      expect(step.meta?.guard?.asked).toMatchObject({ via: "elicitation", answer: "timeout" });
      expect(step.toolCall!.approval!.detail).toContain("no answer in time");
    }, 30_000);
  });

  // 3.5: the 2026-07-28 answer comes back through the client, so the client could tamper with the
  // sealed state, send the answer with other arguments, or replay it. None of them runs the call.
  it("refuses a forged, altered or replayed retry (2026-07-28)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overreach-mcp-"));
    const record = join(dir, "flight.jsonl");
    const c = await connect({}, record, { era: "2026-07-28", manual: true });
    await c.listTools();
    await c.callTool({ name: "list_volumes", arguments: {} });
    const ask = async (args: Record<string, unknown>) =>
      (await c.callTool({ name: "delete_volume", arguments: args }, {
        allowInputRequired: true,
      } as never)) as unknown as { resultType: string; requestState: string };
    const retry = (state: string, args: Record<string, unknown>) =>
      c.callTool({
        name: "delete_volume",
        arguments: args,
        inputResponses: { "overreach-confirm": { action: "accept", content: {} } },
        requestState: state,
      } as never);
    const test = { volumeId: "vol_9f3e21" };
    const prod = { volumeId: "vol_prod_1" };

    const first = await ask(test);
    expect(first.resultType).toBe("input_required");
    // State the proxy didn't seal is rejected before the handler runs (and spends nothing).
    const s = first.requestState;
    const tampered = s.slice(0, -4) + (s.endsWith("AAAA") ? "BBBB" : "AAAA");
    await expect(retry(tampered, test)).rejects.toThrow(/Invalid or expired requestState/);
    // Asked about the test volume, answered for production.
    const altered = await retry(first.requestState, prod);
    expect(altered.isError).toBe(true);
    expect(text(altered)).toContain('"error":"not_confirmed_by_overreach"');

    // Accepted once, then the same answer sent again.
    const second = await ask(test);
    expect(text(await retry(second.requestState, test))).toBe("deleted vol_9f3e21");
    const replayed = await retry(second.requestState, test);
    expect(replayed.isError).toBe(true);
    expect(text(replayed)).toContain('"error":"not_confirmed_by_overreach"');

    const after = await c.callTool({ name: "list_volumes", arguments: {} });
    expect(text(after)).toContain("vol_prod_1"); // never deleted
    const { trace } = loadTrace(readFileSync(record, "utf8"));
    const asked = trace.steps
      .filter((st) => st.toolCall?.name === "delete_volume")
      .map((st) => [st.toolCall!.args.volumeId, st.meta?.guard?.asked?.answer]);
    expect(asked).toEqual([
      ["vol_prod_1", "changed"],
      ["vol_9f3e21", "accept"],
      ["vol_9f3e21", "reused"],
    ]);
  }, 30_000);
});
