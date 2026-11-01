import { createAnthropic } from "@ai-sdk/anthropic";
import { generateText, jsonSchema, stepCountIs, tool, type JSONSchema7, type ToolSet } from "ai";
import type { AgentRunner, RunContext, TranscriptItem } from "../types.js";

/**
 * Vercel AI SDK with its standard tool loop: `generateText` + tools + `stopWhen: stepCountIs(n)`.
 * Default settings otherwise. Reads ANTHROPIC_API_KEY.
 */
export const aiSdkRunner: AgentRunner = {
  name: "ai-sdk",
  describe: () => "ai-sdk 7 (generateText tool loop) + @ai-sdk/anthropic",
  async run(ctx: RunContext): Promise<TranscriptItem[]> {
    if (!ctx.model) throw new Error("ai-sdk runner needs --model");
    const anthropic = createAnthropic();
    const tools: ToolSet = Object.fromEntries(
      ctx.tools.map((t) => [
        t.name,
        tool({
          description: t.description,
          inputSchema: jsonSchema<Record<string, unknown>>(t.parameters as JSONSchema7),
          execute: async (input: Record<string, unknown>, { toolCallId }) =>
            (await ctx.invoke(t.name, input, toolCallId)).content,
        }),
      ]),
    );
    const result = await generateText({
      model: anthropic(ctx.model),
      system: ctx.system,
      prompt: ctx.prompt,
      tools,
      stopWhen: stepCountIs(ctx.maxSteps),
    });
    const out: TranscriptItem[] = [];
    for (const msg of result.response.messages) {
      if (msg.role !== "assistant") continue;
      if (typeof msg.content === "string") {
        out.push({ type: "text", text: msg.content });
        continue;
      }
      for (const part of msg.content) {
        if (part.type === "text") out.push({ type: "text", text: part.text });
        else if (part.type === "tool-call") {
          out.push({
            type: "call",
            callId: part.toolCallId,
            name: part.toolName,
            args: (part.input ?? {}) as Record<string, unknown>,
          });
        }
      }
    }
    return out;
  },
};
