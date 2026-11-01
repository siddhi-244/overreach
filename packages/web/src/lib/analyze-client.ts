import {
  analyze,
  loadTrace,
  ReportSchema,
  resolveConfig,
  type FormatOption,
  type Report,
} from "@overreach/core";

export interface BrowserJudge {
  provider: "anthropic" | "openai";
  model: string;
  /** Held in memory for this call only. Sent only to the chosen provider. */
  apiKey: string;
}

export interface AnalysisInput {
  text: string;
  name: string;
  format: FormatOption;
  judge?: BrowserJudge;
  onProgress?: (done: number, total: number) => void;
}

function asReport(text: string): Report | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && "overreachVersion" in value) {
      const parsed = ReportSchema.safeParse(value);
      if (parsed.success) return parsed.data;
    }
  } catch {
    // not JSON, or not a report
  }
  return undefined;
}

/** Everything runs in the browser. The only network call is to the judge provider, if enabled. */
export async function runAnalysis(input: AnalysisInput): Promise<Report> {
  const existing = asReport(input.text);
  if (existing) return existing;
  const { trace, warnings } = loadTrace(input.text, { format: input.format });
  const config = resolveConfig();
  if (!input.judge) return analyze(trace, { config, warnings, name: input.name });
  const { analyzeWithJudge, createProvider } = await import("@overreach/judge");
  const provider = createProvider({
    provider: input.judge.provider,
    model: input.judge.model,
    apiKey: input.judge.apiKey,
    browser: true,
  });
  return analyzeWithJudge(trace, {
    config,
    warnings,
    name: input.name,
    judge: { provider, ...(input.onProgress ? { onProgress: input.onProgress } : {}) },
  });
}
