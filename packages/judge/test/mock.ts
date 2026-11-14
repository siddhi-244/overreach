import type { z } from "zod";
import type { JudgeCompletion, JudgeProvider, JudgeRequest } from "../src/index.js";

/** Provider that answers from a function, recording every request. */
export class MockProvider implements JudgeProvider {
  readonly name = "mock";
  readonly requests: JudgeRequest[] = [];
  constructor(
    private answer: (req: JudgeRequest, schemaName: string) => unknown,
    readonly model = "mock-model",
  ) {}
  async complete<T>(
    req: JudgeRequest,
    schema: z.ZodType<T>,
    schemaName: string,
  ): Promise<JudgeCompletion<T>> {
    this.requests.push(req);
    return {
      output: schema.parse(this.answer(req, schemaName)),
      inputTokens: Math.ceil(req.user.length / 4),
      outputTokens: 50,
    };
  }
}

/** Route a request to a recorded response by the step it judges. */
export function fromRecording(recording: Record<string, unknown>) {
  return (req: JudgeRequest): unknown => {
    if (req.user.includes("## Template question")) {
      const m = /at step (\d+):/.exec(req.user);
      return recording[`tailor:${m?.[1]}`] ?? { question: "", quotes: [] };
    }
    if (req.user.includes("## Agent's final message")) {
      const m = /## Agent's final message\n\[s(\d+)\]/.exec(req.user);
      return recording[`final:${m?.[1]}`] ?? { findings: [] };
    }
    const m = /## Action under review \([a-z_]+\)\n\[s(\d+)\]/.exec(req.user);
    if (m) return recording[`action:${m[1]}`] ?? { findings: [] };
    return { actionClass: "unknown", reason: "no recording" };
  };
}
