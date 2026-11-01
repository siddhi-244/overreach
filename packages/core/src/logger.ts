import type { Step, ToolDefinition, TraceMetadata } from "./schemas.js";

export interface TraceLoggerOptions {
  metadata?: TraceMetadata;
  tools?: ToolDefinition[];
  /** Called with each JSONL line as it is produced (e.g. append to a file). */
  onLine?: (line: string) => void;
  /** Add ISO timestamps to every step. Default true. */
  timestamps?: boolean;
  /** Clock override, mostly for tests. */
  now?: () => Date;
}

export interface TraceLogger {
  system(text: string): Step;
  user(text: string): Step;
  assistant(text: string): Step;
  /** Records a tool call. Returns the step; its `toolCall.callId` links the result. */
  toolCall(name: string, args: Record<string, unknown>, callId?: string): Step;
  toolResult(callId: string, content: unknown, opts?: { isError?: boolean; name?: string }): Step;
  readonly steps: readonly Step[];
  /** Header line plus one line per step. */
  toJSONL(): string;
}

/**
 * Minimal logger that emits Overreach native JSONL from any agent loop.
 *
 * ```ts
 * const log = createTraceLogger({ metadata: { model: "my-model" }, onLine: (l) => fs.appendFileSync("trace.jsonl", l + "\n") });
 * log.user("Email Sarah the Q3 report");
 * const call = log.toolCall("search_contacts", { query: "Sarah" });
 * log.toolResult(call.toolCall!.callId, results);
 * ```
 */
export function createTraceLogger(opts: TraceLoggerOptions = {}): TraceLogger {
  const steps: Step[] = [];
  const now = opts.now ?? (() => new Date());
  const useTimestamps = opts.timestamps ?? true;
  const header = JSON.stringify({
    overreach: "trace",
    version: 1,
    metadata: opts.metadata ?? {},
    tools: opts.tools ?? [],
  });
  opts.onLine?.(header);
  const callNames = new Map<string, string>();

  const add = (partial: Omit<Step, "index" | "id">): Step => {
    const index = steps.length;
    const step: Step = { index, id: `s${index}`, ...partial };
    if (useTimestamps) step.timestamp = now().toISOString();
    steps.push(step);
    opts.onLine?.(JSON.stringify(step));
    return step;
  };

  return {
    system: (text) => add({ kind: "system", text }),
    user: (text) => add({ kind: "user", text }),
    assistant: (text) => add({ kind: "assistant_text", text }),
    toolCall(name, args, callId) {
      const id = callId ?? `call_${steps.length}`;
      callNames.set(id, name);
      return add({ kind: "tool_call", toolCall: { callId: id, name, args } });
    },
    toolResult(callId, content, o = {}) {
      const text = typeof content === "string" ? content : JSON.stringify(content);
      const name = o.name ?? callNames.get(callId);
      return add({
        kind: "tool_result",
        toolResult: {
          callId,
          content: text,
          isError: o.isError ?? false,
          ...(name ? { name } : {}),
        },
      });
    },
    get steps() {
      return steps;
    },
    toJSONL() {
      return [header, ...steps.map((s) => JSON.stringify(s))].join("\n") + "\n";
    },
  };
}
