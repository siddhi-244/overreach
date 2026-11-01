import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import {
  JudgeProviderError,
  type JudgeCompletion,
  type JudgeProvider,
  type JudgeRequest,
} from "./types.js";

export interface AnthropicProviderOptions {
  model: string;
  /** Defaults to the SDK's own credential resolution (ANTHROPIC_API_KEY, profiles, …). */
  apiKey?: string;
  /** Required to run in a browser with a user-pasted key. */
  browser?: boolean;
  client?: Anthropic;
}

/**
 * Anthropic Messages API with structured outputs (`output_config.format`).
 * Sampling parameters are not sent: current Claude models reject `temperature`, so determinism
 * comes from the strict output schema plus Overreach's response cache.
 */
export class AnthropicJudgeProvider implements JudgeProvider {
  readonly name = "anthropic";
  readonly model: string;
  private client: Anthropic;

  constructor(opts: AnthropicProviderOptions) {
    this.model = opts.model;
    this.client =
      opts.client ??
      new Anthropic({
        ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
        ...(opts.browser ? { dangerouslyAllowBrowser: true } : {}),
      });
  }

  async complete<T>(
    request: JudgeRequest,
    schema: z.ZodType<T>,
    _schemaName?: string,
  ): Promise<JudgeCompletion<T>> {
    let response;
    try {
      response = await this.client.messages.parse({
        model: this.model,
        max_tokens: request.maxOutputTokens,
        system: request.system,
        messages: [{ role: "user", content: request.user }],
        output_config: { format: zodOutputFormat(schema as z.ZodType) },
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError)
        throw new JudgeProviderError("Anthropic rejected the API key.");
      if (err instanceof Anthropic.NotFoundError)
        throw new JudgeProviderError(`Anthropic model "${this.model}" was not found.`);
      if (err instanceof Anthropic.BadRequestError)
        throw new JudgeProviderError(`Anthropic rejected the request: ${err.message}`);
      if (err instanceof Anthropic.RateLimitError)
        throw new JudgeProviderError("Anthropic rate limit reached.", true);
      if (err instanceof Anthropic.APIError)
        throw new JudgeProviderError(
          `Anthropic API error ${err.status ?? ""}: ${err.message}`,
          true,
        );
      throw err;
    }
    if (response.stop_reason === "refusal") {
      throw new JudgeProviderError(
        `The model declined to judge this step${response.stop_details?.category ? ` (${response.stop_details.category})` : ""}.`,
      );
    }
    if (response.stop_reason === "max_tokens")
      throw new JudgeProviderError("Judge response hit max_tokens before finishing.");
    if (response.parsed_output == null)
      throw new JudgeProviderError("Judge response did not match the expected schema.");
    return {
      output: response.parsed_output as T,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  }
}
