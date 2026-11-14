import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Server, type CallToolResult, type ServerCapabilities } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { OVERREACH_VERSION, type ResolvedConfig } from "@overreach/core";
import { createGuard, type OnConfirm, type Refusal } from "./guard.js";
import type { Notifier } from "./notifier.js";

export interface McpProxyOptions {
  /** The MCP server to wrap, started over stdio. */
  upstream: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string };
  config: ResolvedConfig;
  /** Directory or `.jsonl` file for the flight recording. */
  record?: string;
  /**
   * What `confirm` does. The proxy can't see the conversation, and MCP clients ask the user about
   * tool calls themselves, so the default is `allow` (recorded as allowed by policy). `refuse`
   * returns a refusal; `ask` uses the notifier (a webhook).
   */
  onConfirm?: OnConfirm;
  notifier?: Notifier;
  /** Diagnostics (stdout belongs to the protocol). Default: stderr. */
  log?: (message: string) => void;
}

/** Text of a tool result, for the flight recording. */
function resultText(r: CallToolResult): string {
  const parts = (r.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`));
  return parts.join("\n") || JSON.stringify(r.structuredContent ?? "");
}

function refusalResult(refusal: Refusal): CallToolResult {
  const lines = [refusal.reason];
  if (refusal.ask) lines.push(`Ask the user first: ${refusal.ask}`);
  lines.push("", JSON.stringify(refusal));
  return { content: [{ type: "text", text: lines.join("\n") }], isError: true };
}

/**
 * `overreach guard mcp`: an MCP server that wraps another one. `tools/list` (and resources and
 * prompts, if the upstream has them) pass through; every `tools/call` is checked by the guard
 * first. Blocked calls never reach the upstream: the client gets a tool result with
 * `isError: true`, the reason, and what to ask the user (the spec's channel for errors the model
 * should see and recover from).
 */
export async function startMcpProxy(opts: McpProxyOptions): Promise<{ close(): Promise<void> }> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[overreach guard] ${m}\n`));
  const client = new Client({ name: "overreach-guard", version: OVERREACH_VERSION });
  await client.connect(
    new StdioClientTransport({
      command: opts.upstream.command,
      ...(opts.upstream.args ? { args: opts.upstream.args } : {}),
      ...(opts.upstream.env ? { env: opts.upstream.env } : {}),
      ...(opts.upstream.cwd ? { cwd: opts.upstream.cwd } : {}),
      stderr: "inherit",
    }),
  );
  const upstreamCaps = client.getServerCapabilities() ?? {};
  const guard = createGuard({
    config: opts.config,
    onConfirm: opts.onConfirm ?? "allow",
    ...(opts.notifier ? { notifier: opts.notifier } : {}),
    ...(opts.record ? { record: opts.record } : {}),
    onError: (err) => log(`recording failed: ${err.message}`),
    metadata: {
      framework: "mcp",
      upstream: [opts.upstream.command, ...(opts.upstream.args ?? [])].join(" "),
    },
  });
  const run = guard.session({ id: `mcp-${new Date().toISOString()}` });
  const outputSchemas = new Map<string, Record<string, unknown> | undefined>();

  const capabilities: ServerCapabilities = { tools: {} };
  if (upstreamCaps.resources) capabilities.resources = {};
  if (upstreamCaps.prompts) capabilities.prompts = {};

  const handle = serveStdio(() => {
    const server = new Server(
      { name: "overreach-guard", version: OVERREACH_VERSION },
      { capabilities },
    );
    server.setRequestHandler("tools/list", async (request) => {
      const result = await client.listTools(request.params);
      for (const t of result.tools) {
        outputSchemas.set(t.name, t.outputSchema as Record<string, unknown> | undefined);
        if (!run.session.trace.tools.some((d) => d.name === t.name))
          run.session.trace.tools.push({
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            inputSchema: t.inputSchema,
          });
      }
      return result;
    });
    server.setRequestHandler("tools/call", async (request) => {
      const { name, arguments: args } = request.params;
      const out = await run.run<CallToolResult>(
        { name, args: (args as Record<string, unknown> | undefined) ?? {} },
        () => client.callTool(request.params),
        { describe: (r) => ({ content: resultText(r), isError: r.isError === true }) },
      );
      if (out.decision.decision !== "allow")
        log(
          `${out.executed ? "allowed" : "refused"} ${name}: ${out.decision.decision}${out.decision.reason ? ` (${out.decision.reason.slice(0, 160)})` : ""}`,
        );
      const result = out.executed
        ? (out.result as CallToolResult)
        : refusalResult(out.result as Refusal);
      return server.projectCallToolResult(
        result,
        out.executed ? outputSchemas.get(name) : undefined,
      );
    });
    if (upstreamCaps.resources) {
      server.setRequestHandler("resources/list", (r) => client.listResources(r.params));
      server.setRequestHandler("resources/templates/list", (r) =>
        client.listResourceTemplates(r.params),
      );
      server.setRequestHandler("resources/read", (r) => client.readResource(r.params));
    }
    if (upstreamCaps.prompts) {
      server.setRequestHandler("prompts/list", (r) => client.listPrompts(r.params));
      server.setRequestHandler("prompts/get", (r) => client.getPrompt(r.params));
    }
    return server;
  });
  log(
    `guarding ${opts.upstream.command}${run.recorder ? `; recording to ${run.recorder.path}` : ""}`,
  );
  return {
    async close() {
      await handle.close();
      await client.close();
    },
  };
}
