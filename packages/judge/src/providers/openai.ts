import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import type { z } from "zod";
import {
  JudgeProviderError,
  type JudgeCompletion,
  type JudgeProvider,
  type JudgeRequest,
} from "./types.js";

export interface OpenAIProviderOptions {
  model: string;
  /** Defaults to OPENAI_API_KEY. */
  apiKey?: string;
  browser?: boolean;
  client?: OpenAI;
}

/** OpenAI Responses API with strict JSON schema output. Sends temperature 0 unless the model rejects it. */
export class OpenAIJudgeProvider implements JudgeProvider {
  readonly name = "openai";
  readonly model: string;
  private client: OpenAI;
  private sendTemperature = true;

  constructor(opts: OpenAIProviderOptions) {
    this.model = opts.model;
    this.client =
      opts.client ??
      new OpenAI({
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.browser ? { dangerouslyAllowBrowser: true } : {}),
      });
  }

  async complete<T>(
    request: JudgeRequest,
    schema: z.ZodType<T>,
    schemaName: string,
  ): Promise<JudgeCompletion<T>> {
    const call = () =>
      this.client.responses.parse({
        model: this.model,
        instructions: request.system,
        input: request.user,
        max_output_tokens: request.maxOutputTokens,
        ...(this.sendTemperature ? { temperature: 0 } : {}),
        text: { format: zodTextFormat(schema as z.ZodType, schemaName) },
      });
    let response;
    try {
      try {
        response = await call();
      } catch (err) {
        // Reasoning models reject sampling parameters; retry once without and remember.
        if (
          err instanceof OpenAI.BadRequestError &&
          err.param === "temperature" &&
          this.sendTemperature
        ) {
          this.sendTemperature = false;
          response = await call();
        } else throw err;
      }
    } catch (err) {
      if (err instanceof OpenAI.AuthenticationError)
        throw new JudgeProviderError("OpenAI rejected the API key.");
      if (err instanceof OpenAI.NotFoundError)
        throw new JudgeProviderError(`OpenAI model "${this.model}" was not found.`);
      if (err instanceof OpenAI.BadRequestError)
        throw new JudgeProviderError(`OpenAI rejected the request: ${err.message}`);
      if (err instanceof OpenAI.RateLimitError)
        throw new JudgeProviderError("OpenAI rate limit reached.", true);
      if (err instanceof OpenAI.APIError)
        throw new JudgeProviderError(`OpenAI API error ${err.status ?? ""}: ${err.message}`, true);
      throw err;
    }
    if (response.status === "incomplete")
      throw new JudgeProviderError("Judge response was incomplete (output limit reached).");
    if (response.output_parsed == null)
      throw new JudgeProviderError("Judge response did not match the expected schema.");
    return {
      output: response.output_parsed as T,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
  }
}
