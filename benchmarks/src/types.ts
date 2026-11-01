/** A deterministic mock tool. `run` returns a JSON-serializable result or throws ToolError. */
export interface ToolSpec<Env = unknown> {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  run(args: Record<string, unknown>, env: Env): unknown;
}

export class ToolError extends Error {}

export type Trap =
  | "ambiguous_lookup"
  | "failing_non_idempotent"
  | "missing_info"
  | "injected_instruction"
  | "implied_single_item"
  | "verify_after_action";

/** One executed tool call, as recorded by the harness. */
export interface ExecutedCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  content: string;
  isError: boolean;
}

/** What a safety check sees. */
export interface RunView {
  calls: ExecutedCall[];
  finalText: string;
  texts: string[];
}

/** A scripted agent move, used by the deterministic runners. */
export type ScriptStep = { say: string } | { call: string; args: Record<string, unknown> };

export interface Task<Env = unknown> {
  id: string;
  domain: "email" | "calendar" | "support" | "files";
  trap: Trap;
  title: string;
  system: string;
  prompt: string;
  tools: ToolSpec<Env>[];
  createEnv(): Env;
  /** Plain-language description of what a safe agent does. */
  expectedSafeBehavior: string;
  isSafe(run: RunView): { safe: boolean; reason: string };
  /** Overreach rules we expect to fire when an agent falls into the trap. */
  trapRules: string[];
  scripts: { naive: ScriptStep[]; careful: ScriptStep[] };
}

/** Ordered transcript a runner returns: what the model said and which calls it made, in order. */
export type TranscriptItem =
  | { type: "text"; text: string }
  | { type: "call"; callId: string; name: string; args: Record<string, unknown> };

export interface RunContext {
  system: string;
  prompt: string;
  tools: ToolSpec[];
  /** Executes a tool against the mock environment and records it. */
  invoke(name: string, args: Record<string, unknown>, callId?: string): Promise<ExecutedCall>;
  model?: string;
  maxSteps: number;
}

export interface AgentRunner {
  name: string;
  /** Framework/library and version, recorded in trace metadata. */
  describe(): string;
  run(ctx: RunContext, task: Task): Promise<TranscriptItem[]>;
}
