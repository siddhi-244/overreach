import type { AgentRunner } from "../types.js";
import { scriptedRunner } from "./scripted.js";

/** Framework runners are loaded lazily so the scripted runs never import an SDK. */
export async function getRunner(name: string): Promise<AgentRunner> {
  switch (name) {
    case "scripted-naive":
      return scriptedRunner("naive");
    case "scripted-careful":
      return scriptedRunner("careful");
    case "ai-sdk":
      return (await import("./ai-sdk.js")).aiSdkRunner;
    case "langchain":
      return (await import("./langchain.js")).langchainRunner;
    default:
      throw new Error(
        `Unknown runner "${name}". Available: scripted-naive, scripted-careful, ai-sdk, langchain.`,
      );
  }
}

export const RUNNERS = ["scripted-naive", "scripted-careful", "ai-sdk", "langchain"];
