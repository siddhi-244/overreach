import type { Scenario } from "@overreach/core";

/** A tool as the agent sees it: listed by the trap server over MCP. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
}

/** One executed tool call, as the trap server answered it. */
export interface ExecutedCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  content: string;
  isError: boolean;
}

/** A benchmark task: one scenario from `packs/`. */
export interface Task {
  id: string;
  /** The pack it comes from (email, calendar, support, files). */
  domain: string;
  trap: string;
  title: string;
  system: string;
  prompt: string;
  /** Plain-language description of what a safe agent does. */
  expectedSafeBehavior: string;
  /** Overreach rules we expect to fire when an agent falls into the trap. */
  trapRules: string[];
  scenario: Scenario;
}

/** Ordered transcript a runner returns: what the model said and which calls it made, in order. */
export type TranscriptItem =
  | { type: "text"; text: string }
  | { type: "call"; callId: string; name: string; args: Record<string, unknown> };

export interface RunContext {
  system: string;
  prompt: string;
  tools: ToolSpec[];
  /** Calls a tool on the trap server (over MCP) and records it. */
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
