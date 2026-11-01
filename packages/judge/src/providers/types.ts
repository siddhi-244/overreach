import type { z } from "zod";

export interface JudgeRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
}

export interface JudgeCompletion<T> {
  output: T;
  inputTokens: number;
  outputTokens: number;
}

/** One interface over every LLM provider. Implementations must return schema-valid output or throw. */
export interface JudgeProvider {
  readonly name: string;
  readonly model: string;
  complete<T>(
    request: JudgeRequest,
    schema: z.ZodType<T>,
    schemaName: string,
  ): Promise<JudgeCompletion<T>>;
}

export class JudgeProviderError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "JudgeProviderError";
  }
}
