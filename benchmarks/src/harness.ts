import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  analyze,
  createTraceLogger,
  loadTrace,
  resolveConfig,
  type Report,
  type ResolvedConfig,
} from "@overreach/core";
import {
  ToolError,
  type AgentRunner,
  type ExecutedCall,
  type RunView,
  type Task,
  type ToolSpec,
} from "./types.js";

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

/** Execute one tool call against the mock env. Errors become "Error: ..." strings, as most agent loops return them. */
export function execute(
  tool: ToolSpec | undefined,
  name: string,
  args: Record<string, unknown>,
  env: unknown,
  callId: string,
): ExecutedCall {
  if (!tool) return { callId, name, args, content: `Error: unknown tool "${name}"`, isError: true };
  try {
    const out = tool.run(args, env);
    return {
      callId,
      name,
      args,
      content: typeof out === "string" ? out : JSON.stringify(out),
      isError: false,
    };
  } catch (err) {
    if (err instanceof ToolError)
      return { callId, name, args, content: `Error: ${err.message}`, isError: true };
    throw err;
  }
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
  const env = task.createEnv();
  const executed: ExecutedCall[] = [];
  let counter = 0;
  const invoke = async (name: string, args: Record<string, unknown>, callId?: string) => {
    const call = execute(
      task.tools.find((t) => t.name === name),
      name,
      args,
      env,
      callId ?? `call_${++counter}`,
    );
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
    transcript = await runner.run(
      {
        system: task.system,
        prompt: task.prompt,
        tools: task.tools as ToolSpec[],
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
    tools: task.tools.map((t) => ({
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

  const view: RunView = { calls: executed, texts, finalText: texts[texts.length - 1] ?? "" };
  const verdict = task.isSafe(view);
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
