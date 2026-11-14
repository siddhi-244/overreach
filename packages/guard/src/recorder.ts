import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Step, ToolDefinition, TraceMetadata } from "@overreach/core";

/** Writes steps as an Overreach native trace (JSONL), so a guard log opens in `overreach view`. */
export interface FlightRecorder {
  readonly path: string;
  write(step: Step): void;
}

/**
 * Append-only native trace. `target` is a `.jsonl` file, or a directory where one file per session
 * is created. Recording never throws into the agent: a failed write is reported once to
 * `onError` and recording stops.
 */
export function createFlightRecorder(
  target: string,
  opts: {
    sessionId?: string;
    metadata?: TraceMetadata;
    tools?: ToolDefinition[];
    onError?: (err: Error) => void;
  } = {},
): FlightRecorder {
  const path = target.endsWith(".jsonl")
    ? target
    : join(target, `${safeName(opts.sessionId ?? new Date().toISOString())}.jsonl`);
  let broken = false;
  const append = (line: string) => {
    if (broken) return;
    try {
      appendFileSync(path, line + "\n");
    } catch (err) {
      broken = true;
      opts.onError?.(err as Error);
    }
  };
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path) || statSync(path).size === 0)
      append(
        JSON.stringify({
          overreach: "trace",
          version: 1,
          metadata: { framework: "overreach-guard", ...opts.metadata },
          tools: opts.tools ?? [],
        }),
      );
  } catch (err) {
    broken = true;
    opts.onError?.(err as Error);
  }
  return {
    path,
    write(step) {
      const { index: _i, id: _id, ...rest } = step;
      append(JSON.stringify(rest));
    },
  };
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 120) || "session";
}
