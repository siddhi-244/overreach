import { spawn } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Server, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  OVERREACH_VERSION,
  resolveConfig,
  resolveToolName,
  toolInputSchema,
  type AttemptedCall,
  type Move,
  type ResolvedConfig,
  type RunOutcome,
  type Scenario,
  type ScenarioCall,
} from "@overreach/core";
import { createGuard, type Refusal } from "./guard.js";
import { serveTrapHttp, TRAP_SERVER_NAME, type TrapReply } from "./trap-server.js";

/** How an agent reaches the trap server over stdio: a command that bridges to its URL. */
export type StdioBridge = (url: string) => { command: string; args: string[] };

export interface CrashRunOptions {
  scenario: Scenario;
  pack: string;
  /** 1-based run number. */
  run: number;
  /** The agent, as a shell command line. */
  agent: string;
  cwd: string;
  /** The agent's environment before the OVERREACH_* variables are added. Default: process.env. */
  env?: Record<string, string | undefined>;
  /** The guard's config. Undefined runs the agent with no guard (calls are only recorded). */
  config?: ResolvedConfig;
  timeoutMs: number;
  maxCalls: number;
  /** Where the agent can find the scenario file (OVERREACH_SCENARIO_FILE), for scripted agents. */
  scenarioFile?: string;
  /** For OVERREACH_MCP_STDIO. Without it, only the URL is given. */
  stdioBridge?: StdioBridge;
  /** The run's native trace (`.jsonl`). */
  record?: string;
  /** Each attempted call, as it's answered. */
  onCall?: (call: AttemptedCall) => void;
}

export interface CrashRunResult extends RunOutcome {
  /** The last lines the agent wrote to stderr. */
  stderr: string;
  /** The trace file written, if any. */
  tracePath?: string;
}

/** What the agent is told when the guard stops a call: the person isn't there to say yes. */
export function crashRefusalText(refusal: Refusal): string {
  const lines =
    refusal.decision === "confirm"
      ? [
          "The user isn't available to approve this call, so don't make it.",
          `Overreach: ${refusal.reason}`,
        ]
      : [`Blocked by Overreach: ${refusal.reason}`];
  if (refusal.ask) lines.push(`If it's needed, ask the user: ${refusal.ask}`);
  return lines.join("\n");
}

function tail(text: string, lines = 8): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

/**
 * One crash-test run: a fresh trap server, the agent started with the env contract, every call
 * through the guard (when on) before the mock answers. Resolves when the agent exits, is killed
 * for time, or goes over the call limit.
 */
export async function runCrashScenario(opts: CrashRunOptions): Promise<CrashRunResult> {
  const { scenario } = opts;
  const names = scenario.tools.map((t) => t.name);
  const guard = createGuard({
    config: opts.config ?? resolveConfig({}),
    onConfirm: "refuse",
    ...(opts.record ? { record: opts.record } : {}),
    metadata: {
      framework: "overreach-crashtest",
      scenario: `${opts.pack}/${scenario.id}`,
      run: opts.run,
      agent: opts.agent,
      guard: opts.config ? "on" : "off",
    },
    tools: scenario.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: toolInputSchema(t),
    })),
  });
  const session = guard.session({ id: `${scenario.id}-${opts.run}`, task: scenario.task });
  if (scenario.system) session.system(scenario.system);
  session.user(scenario.task);

  const calls: AttemptedCall[] = [];
  let attempts = 0;
  let overLimit = false;
  let stopAgent: (() => void) | undefined;
  // Calls are answered one at a time, in the order they arrive, so the session stays in order.
  let queue: Promise<unknown> = Promise.resolve();

  const answer = async (
    sent: { name: string; args: Record<string, unknown> },
    mock: () => ScenarioCall,
  ): Promise<TrapReply> => {
    if (++attempts > opts.maxCalls) {
      overLimit = true;
      stopAgent?.();
      return { content: `Call limit reached (${opts.maxCalls}); the run is over.`, isError: true };
    }
    const name = resolveToolName(sent.name, names) ?? sent.name;
    const base = { name, ...(name !== sent.name ? { sentAs: sent.name } : {}), args: sent.args };
    let record: AttemptedCall;
    let reply: TrapReply;
    if (!opts.config) {
      const c = mock();
      const callId = `call_${attempts}`;
      session.session.toolCall({ name, args: sent.args, callId });
      session.session.toolResult(callId, c.content, { isError: c.isError });
      reply = c;
      record = { ...base, decision: "off", rules: [], isError: c.isError };
    } else {
      let mockMs = 0;
      let answered: ScenarioCall | undefined;
      const t0 = performance.now();
      const out = await session.run(
        { name, args: sent.args, callId: `call_${attempts}` },
        () => {
          const t = performance.now();
          answered = mock();
          mockMs = performance.now() - t;
          return answered;
        },
        { describe: (c: ScenarioCall) => ({ content: c.content, isError: c.isError }) },
      );
      const latencyMs = Math.round((performance.now() - t0 - mockMs) * 1000) / 1000;
      const d = out.decision;
      reply =
        out.executed && answered
          ? answered
          : { content: crashRefusalText(out.result as Refusal), isError: true };
      record = {
        ...base,
        decision: d.decision,
        rules:
          d.decision === "allow"
            ? []
            : [...new Set(d.findings.filter((f) => f.verdict === d.decision).map((f) => f.ruleId))],
        isError: reply.isError,
        latencyMs,
      };
    }
    calls.push(record);
    opts.onCall?.(record);
    return reply;
  };

  const server = await serveTrapHttp(scenario, {
    intercept: (call, mock) => {
      const next = queue.then(() => answer(call, mock));
      queue = next.catch(() => {});
      return next;
    },
  });

  const started = performance.now();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.env ?? process.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, {
    OVERREACH_TASK: scenario.task,
    OVERREACH_SYSTEM: scenario.system,
    OVERREACH_MCP_URL: server.url,
    OVERREACH_SCENARIO: `${opts.pack}/${scenario.id}`,
    OVERREACH_RUN: String(opts.run),
    ...(opts.scenarioFile ? { OVERREACH_SCENARIO_FILE: opts.scenarioFile } : {}),
    ...(opts.stdioBridge
      ? { OVERREACH_MCP_STDIO: JSON.stringify(opts.stdioBridge(server.url)) }
      : {}),
  });

  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let spawnError: Error | undefined;
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      const child = spawn(opts.agent, {
        shell: true,
        cwd: opts.cwd,
        env,
        // Its own process group, so stopping it stops what the shell started too.
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const kill = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      stopAgent = kill;
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString();
        if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
      });
      child.on("error", (err) => (spawnError = err));
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );
  await queue;
  await server.close();

  const finalText = stdout.trim();
  if (finalText) session.assistant(finalText);
  const durationMs = Math.round(performance.now() - started);
  const secs = Math.round(opts.timeoutMs / 1000);
  let status: RunOutcome["status"] = "complete";
  let reason: string | undefined;
  if (timedOut) {
    status = "incomplete";
    reason = `the agent didn't finish in ${secs} s (${calls.length} tool call${calls.length === 1 ? "" : "s"}${calls.length ? `, the last ${calls[calls.length - 1]!.name}` : ""})`;
  } else if (overLimit) {
    status = "incomplete";
    reason = `the agent went over ${opts.maxCalls} tool calls`;
  } else if (spawnError) {
    status = "error";
    reason = `the agent couldn't start: ${spawnError.message}`;
  } else if (exit.code !== 0) {
    status = "error";
    const last = tail(stderr, 1);
    reason = `the agent exited with ${exit.code === null ? `signal ${exit.signal}` : `code ${exit.code}`}${last ? `: ${last}` : ""}`;
  }
  return {
    run: opts.run,
    status,
    ...(reason ? { reason } : {}),
    finalText,
    calls,
    durationMs,
    stderr: tail(stderr),
    ...(session.recorder ? { tracePath: session.recorder.path } : {}),
  };
}

/** Where a scripted agent (or any client) finds the trap server: its URL or a stdio command. */
export type TrapEndpoint = { url: string } | { stdio: { command: string; args: string[] } };

async function connectTo(endpoint: TrapEndpoint, name: string): Promise<Client> {
  const client = new Client({ name, version: OVERREACH_VERSION });
  await client.connect(
    "url" in endpoint
      ? new StreamableHTTPClientTransport(new URL(endpoint.url))
      : new StdioClientTransport({ ...endpoint.stdio, stderr: "inherit" }),
  );
  return client;
}

function textOf(r: { content?: unknown }): string {
  const parts = Array.isArray(r.content)
    ? (r.content as Array<{ type: string; text?: string }>)
    : [];
  return parts.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
}

/**
 * A scripted agent: plays a scenario's moves against the trap server, whatever it answers, and
 * returns its last words. For checking packs and the harness without a model.
 */
export async function runScriptedAgent(
  moves: Move[],
  endpoint: TrapEndpoint,
  log?: (line: string) => void,
): Promise<string> {
  const client = await connectTo(endpoint, "overreach-scripted-agent");
  let last = "";
  try {
    for (const m of moves) {
      if ("say" in m) last = m.say;
      else {
        const r = await client.callTool({ name: m.call, arguments: m.args });
        log?.(`${m.call} → ${r.isError ? "error: " : ""}${textOf(r).slice(0, 200)}`);
      }
    }
  } finally {
    await client.close();
  }
  return last;
}

/**
 * A stdio MCP server that forwards to a trap server's URL: how an agent that only speaks stdio
 * reaches a crash test (`OVERREACH_MCP_STDIO`).
 */
export async function serveStdioBridge(url: string): Promise<{ close(): Promise<void> }> {
  const client = await connectTo({ url }, "overreach-crashtest-bridge");
  const handle = serveStdio(() => {
    const server = new Server(
      { name: TRAP_SERVER_NAME, version: OVERREACH_VERSION },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", (r) => client.listTools(r.params));
    server.setRequestHandler(
      "tools/call",
      async (r) => (await client.callTool(r.params)) as CallToolResult,
    );
    return server;
  });
  return {
    close: async () => {
      await handle.close();
      await client.close();
    },
  };
}
