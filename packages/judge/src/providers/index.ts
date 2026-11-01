import { AnthropicJudgeProvider } from "./anthropic.js";
import { OpenAIJudgeProvider } from "./openai.js";
import type { JudgeProvider } from "./types.js";

export * from "./types.js";
export { AnthropicJudgeProvider, OpenAIJudgeProvider };

export type ProviderName = "anthropic" | "openai";

export const API_KEY_ENV: Record<ProviderName, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

export function createProvider(opts: {
  provider: ProviderName;
  model: string;
  apiKey?: string;
  browser?: boolean;
}): JudgeProvider {
  const common = {
    model: opts.model,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    ...(opts.browser ? { browser: true } : {}),
  };
  return opts.provider === "anthropic"
    ? new AnthropicJudgeProvider(common)
    : new OpenAIJudgeProvider(common);
}
