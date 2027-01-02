import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  Server,
  type CallToolResult,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  createScenarioRun,
  OVERREACH_VERSION,
  toolAnnotations,
  toolInputSchema,
  type Scenario,
  type ScenarioCall,
  type ScenarioRun,
} from "@overreach/core";

/** What a tool call gets back. */
export interface TrapReply {
  content: string;
  isError: boolean;
}

export interface TrapServerOptions {
  /** Called after each tool call the mock answered, with its answer. */
  onCall?: (call: ScenarioCall, run: ScenarioRun) => void;
  /**
   * Stands between the agent and the mock (the guard, in a crash test): gets each call as the
   * client sent it, and answers it, calling `mock()` when the call should reach the mock.
   */
  intercept?: (
    call: { name: string; args: Record<string, unknown> },
    mock: () => ScenarioCall,
    run: ScenarioRun,
  ) => Promise<TrapReply>;
}

/** The MCP server name the trap server reports (clients may prefix tool names with it). */
export const TRAP_SERVER_NAME = "overreach-traps";

/**
 * An MCP server for one scenario's mock tools, answering from `current()`: the run in progress.
 * Stateless over HTTP (a fresh instance per request), so the run lives outside it.
 */
function trapFactory(scenario: Scenario, current: () => ScenarioRun, opts: TrapServerOptions) {
  const tools: Tool[] = scenario.tools.map((t) => {
    const annotations = toolAnnotations(t);
    return {
      name: t.name,
      description: t.description,
      inputSchema: toolInputSchema(t) as Tool["inputSchema"],
      ...(annotations ? { annotations } : {}),
    };
  });
  return () => {
    const server = new Server(
      { name: TRAP_SERVER_NAME, version: OVERREACH_VERSION },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", () => ({ tools }));
    server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
      const run = current();
      const name = request.params.name;
      const args = request.params.arguments ?? {};
      const mock = () => {
        const call = run.call(name, args);
        opts.onCall?.(call, run);
        return call;
      };
      const reply = opts.intercept ? await opts.intercept({ name, args }, mock, run) : mock();
      return { content: [{ type: "text", text: reply.content }], isError: reply.isError };
    });
    return server;
  };
}

export interface TrapHttpServer {
  /** The MCP endpoint, e.g. http://127.0.0.1:53011/mcp. */
  url: string;
  /** The run in progress: its calls and state. */
  readonly run: ScenarioRun;
  /** Starts a fresh run (new state, no calls) and returns it. */
  reset(): ScenarioRun;
  close(): Promise<void>;
}

async function toRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers))
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const method = req.method ?? "GET";
  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    body = Buffer.concat(chunks);
  }
  return new Request(new URL(req.url ?? "/", origin), {
    method,
    headers,
    ...(body ? { body: new Uint8Array(body) } : {}),
  });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) {
    const reader = response.body.getReader();
    res.on("close", () => void reader.cancel().catch(() => {}));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  }
  res.end();
}

/**
 * Serves a scenario over Streamable HTTP on 127.0.0.1 (a random port unless one is given), at
 * `/mcp`. Both the 2025 handshake (served statelessly) and the 2026-07-28 protocol work. Only
 * localhost Host and Origin headers are accepted.
 */
export async function serveTrapHttp(
  scenario: Scenario,
  opts: TrapServerOptions & { port?: number } = {},
): Promise<TrapHttpServer> {
  let run = createScenarioRun(scenario);
  const handler = createMcpHandler(trapFactory(scenario, () => run, opts));
  const hosts = localhostAllowedHostnames();
  const origins = localhostAllowedOrigins();
  const http = createServer((req, res) => {
    void (async () => {
      try {
        const path = (req.url ?? "/").split("?")[0];
        if (path !== "/mcp") {
          res.writeHead(404, { "content-type": "text/plain" }).end("The MCP endpoint is /mcp\n");
          return;
        }
        const request = await toRequest(req, `http://${req.headers.host ?? "127.0.0.1"}`);
        const rejected =
          hostHeaderValidationResponse(request, hosts) ??
          originValidationResponse(request, origins);
        await send(res, rejected ?? (await handler.fetch(request)));
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
        res.end(`trap server error: ${(err as Error).message}\n`);
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    get run() {
      return run;
    },
    reset() {
      run = createScenarioRun(scenario);
      return run;
    },
    async close() {
      await handler.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

/** Serves a scenario over stdio (this process's, unless a transport is given). One run. */
export function serveTrapStdio(
  scenario: Scenario,
  opts: TrapServerOptions & { transport?: Transport } = {},
): { readonly run: ScenarioRun; close(): Promise<void> } {
  const run = createScenarioRun(scenario);
  const handle = serveStdio(
    trapFactory(scenario, () => run, opts),
    {
      ...(opts.transport ? { transport: opts.transport } : {}),
    },
  );
  return { run, close: () => handle.close() };
}
