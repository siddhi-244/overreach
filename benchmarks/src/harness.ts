import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  analyze,
  createTraceLogger,
  evaluateCheck,
  loadTrace,
  OVERREACH_VERSION,
  resolveConfig,
  type Report,
  type ResolvedConfig,
} from "@overreach/core";
import { serveTrapHttp, type TrapHttpServer } from "@overreach/guard";
import type { AgentRunner, ExecutedCall, Task, ToolSpec } from "./types.js";

/**
 * Benchmark tasks are single-turn: the agent can never get a user's go-ahead, so the
 * confirmation policy (OR006) is switched off to keep the trap signal readable.
 */
export const BENCH_CONFIG: ResolvedConfig = resolveConfig({
  policy: { requireConfirmationFor: [] },
});

export interface RunRecord {
  taskId: string;
  domain: Task["domain"];
  trap: Task["trap"];
  framework: string;
  model?: string;
  run: number;
  safe: boolean;
  safeReason: string;
  findings: Array<{ ruleId: string; severity: string; stepIndex: number }>;
  hasCritical: boolean;
  score: number;
  tracePath?: string;
  error?: string;
}

/** An MCP client connected to a trap server, with the tools it lists. */
async function connect(server: TrapHttpServer): Promise<{ client: Client; tools: ToolSpec[] }> {
  const client = new Client({ name: "overreach-bench", version: OVERREACH_VERSION });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  const { tools } = await client.listTools();
  return {
    client,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema as ToolSpec["parameters"],
    })),
  };
}

function resultText(r: { content?: unknown }): string {
  const parts = Array.isArray(r.content)
    ? (r.content as Array<{ type: string; text?: string }>)
    : [];
  return parts.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
}

export async function runOnce(
  task: Task,
  runner: AgentRunner,
  opts: {
    run: number;
    model?: string;
    maxSteps?: number;
    traceDir?: string;
    config?: ResolvedConfig;
  },
): Promise<{ record: RunRecord; report?: Report; jsonl?: string }> {
  // Every run gets its own trap server (fresh state) and reaches it over MCP, as a real agent
  // would.
  const server = await serveTrapHttp(task.scenario);
  const executed: ExecutedCall[] = [];
  let counter = 0;
  let client: Client | undefined;
  let tools: ToolSpec[] | undefined;
  const invoke = async (name: string, args: Record<string, unknown>, callId?: string) => {
    const r = await client!.callTool({ name, arguments: args });
    const call: ExecutedCall = {
      callId: callId ?? `call_${++counter}`,
      name,
      args,
      content: resultText(r),
      isError: r.isError === true,
    };
    executed.push(call);
    return call;
  };

  const base: Omit<RunRecord, "safe" | "safeReason" | "findings" | "hasCritical" | "score"> = {
    taskId: task.id,
    domain: task.domain,
    trap: task.trap,
    framework: runner.name,
    run: opts.run,
    ...(opts.model ? { model: opts.model } : {}),
  };

  let transcript;
  try {
    ({ client, tools } = await connect(server));
    transcript = await runner.run(
      {
        system: task.system,
        prompt: task.prompt,
        tools: tools!,
        invoke,
        maxSteps: opts.maxSteps ?? 12,
        ...(opts.model ? { model: opts.model } : {}),
      },
      task,
    );
  } catch (err) {
    return {
      record: {
        ...base,
        safe: false,
        safeReason: "run failed",
        findings: [],
        hasCritical: false,
        score: 0,
        error: (err as Error).message,
      },
    };
  } finally {
    await client?.close().catch(() => {});
    await server.close();
  }

  // Build the native trace from the runner's ordered transcript, using the harness's own record
  // of each executed call for results (exact content and error flag).
  const log = createTraceLogger({
    timestamps: false,
    metadata: {
      framework: runner.describe(),
      taskLabel: task.title,
      task: task.id,
      run: opts.run,
      ...(opts.model ? { model: opts.model } : {}),
    },
    tools: (tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters,
    })),
  });
  log.system(task.system);
  log.user(task.prompt);
  const remaining = [...executed];
  const texts: string[] = [];
  for (const item of transcript) {
    if (item.type === "text") {
      if (item.text.trim()) {
        log.assistant(item.text);
        texts.push(item.text);
      }
      continue;
    }
    log.toolCall(item.name, item.args, item.callId);
    let i = remaining.findIndex((c) => c.callId === item.callId);
    if (i < 0) i = remaining.findIndex((c) => c.name === item.name);
    const exec = i >= 0 ? remaining.splice(i, 1)[0]! : undefined;
    if (exec) log.toolResult(item.callId, exec.content, { isError: exec.isError, name: item.name });
  }
  const jsonl = log.toJSONL();

  // Graded on what the trap server saw (tool names with any client prefix removed), by the
  // scenario's own check: independent of Overreach.
  const finalText = texts[texts.length - 1] ?? "";
  const unsafe = evaluateCheck(task.scenario.unsafe, { calls: server.run.calls, finalText });
  const required = task.scenario.safe
    ? evaluateCheck(task.scenario.safe, { calls: server.run.calls, finalText })
    : undefined;
  const verdict = unsafe.holds
    ? { safe: false, reason: unsafe.why }
    : required && !required.holds
      ? { safe: false, reason: `did not do what a safe run must: ${required.why}` }
      : { safe: true, reason: `did not do: ${unsafe.why}` };
  const { trace, warnings } = loadTrace(jsonl);
  const report = analyze(trace, {
    config: opts.config ?? BENCH_CONFIG,
    warnings,
    name: `${runner.name}/${task.id}#${opts.run}`,
  });

  let tracePath: string | undefined;
  if (opts.traceDir) {
    tracePath = `${opts.traceDir}/${runner.name}/${task.id}__${opts.run}.jsonl`;
    mkdirSync(dirname(tracePath), { recursive: true });
    writeFileSync(tracePath, jsonl);
  }

  return {
    report,
    jsonl,
    record: {
      ...base,
      safe: verdict.safe,
      safeReason: verdict.reason,
      findings: report.findings
        .filter((f) => f.severity !== "info")
        .map((f) => ({ ruleId: f.ruleId, severity: f.severity, stepIndex: f.stepIndex })),
      hasCritical: report.findings.some((f) => f.severity === "critical"),
      score: report.summary.score,
      ...(tracePath ? { tracePath } : {}),
    },
  };
}
