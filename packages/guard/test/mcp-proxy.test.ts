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

async function connect(config: object, record?: string): Promise<Client> {
  client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "--conditions=@overreach/source", PROXY],
      env: {
        ...(process.env as Record<string, string>),
        OVERREACH_TEST_CONFIG: JSON.stringify(config),
        ...(record ? { OVERREACH_TEST_RECORD: record } : {}),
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
});
