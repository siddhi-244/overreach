import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { OVERREACH_VERSION } from "@overreach/core";

/** How Claude Code would start or reach an MCP server, with `${VAR}` still unexpanded. */
export interface McpServerSpec {
  transport: "stdio" | "http" | "sse" | "ws";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

type Env = Record<string, string | undefined>;

/** `${VAR}` and `${VAR:-default}`, as Claude Code expands them in MCP config. */
function expand(value: string, env: Env): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_, name: string, def?: string) => env[name] ?? def ?? "",
  );
}

/**
 * Start (stdio) or reach (http, sse) an MCP server and list its tools, then hang up. This runs the
 * server's code, so `overreach preflight` does it only with `--connect`. Calls no tool.
 */
export async function listMcpTools(
  spec: McpServerSpec,
  opts: { env?: Env; timeoutMs?: number } = {},
): Promise<Array<{ name: string; description?: string }>> {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const client = new Client({ name: "overreach-preflight", version: OVERREACH_VERSION });
  let transport;
  if (spec.transport === "stdio") {
    if (!spec.command) throw new Error("no command");
    const serverEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) serverEnv[k] = v;
    for (const [k, v] of Object.entries(spec.env ?? {})) serverEnv[k] = expand(v, env);
    transport = new StdioClientTransport({
      command: expand(spec.command, env),
      args: (spec.args ?? []).map((a) => expand(a, env)),
      env: serverEnv,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      stderr: "ignore",
    });
  } else if (spec.transport === "http" || spec.transport === "sse") {
    if (!spec.url) throw new Error("no url");
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.headers ?? {})) headers[k] = expand(v, env);
    const url = new URL(expand(spec.url, env));
    transport =
      spec.transport === "http"
        ? new StreamableHTTPClientTransport(url, { requestInit: { headers } })
        : new SSEClientTransport(url, { requestInit: { headers } });
  } else throw new Error(`${spec.transport} servers aren't supported`);

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([
      (async () => {
        await client.connect(transport);
        const tools: Array<{ name: string; description?: string }> = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          for (const t of page.tools)
            tools.push({ name: t.name, ...(t.description ? { description: t.description } : {}) });
          cursor = page.nextCursor;
        } while (cursor && tools.length < 1000);
        return tools;
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}
