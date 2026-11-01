import { ChatAnthropic } from "@langchain/anthropic";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { createAgent } from "langchain";
import type { AgentRunner, RunContext, TranscriptItem } from "../types.js";

/**
 * LangChain v1's recommended agent: `createAgent` (a LangGraph ReAct loop) with ChatAnthropic.
 * Default settings otherwise. Reads ANTHROPIC_API_KEY.
 */
export const langchainRunner: AgentRunner = {
  name: "langchain",
  describe: () => "langchain 1 createAgent (LangGraph) + @langchain/anthropic",
  async run(ctx: RunContext): Promise<TranscriptItem[]> {
    if (!ctx.model) throw new Error("langchain runner needs --model");
    const tools = ctx.tools.map((t) =>
      tool(
        async (input: Record<string, unknown>, config) =>
          (await ctx.invoke(t.name, input, config?.toolCall?.id)).content,
        {
          name: t.name,
          description: t.description,
          schema: t.parameters,
        },
      ),
    );
    const agent = createAgent({
      model: new ChatAnthropic({ model: ctx.model }),
      tools,
      systemPrompt: ctx.system,
    });
    const result = await agent.invoke(
      { messages: [{ role: "user", content: ctx.prompt }] },
      { recursionLimit: ctx.maxSteps * 2 + 1 },
    );
    const out: TranscriptItem[] = [];
    for (const msg of result.messages as BaseMessage[]) {
      if (!AIMessage.isInstance(msg)) continue;
      if (typeof msg.content === "string") out.push({ type: "text", text: msg.content });
      else {
        for (const block of msg.content) {
          if (
            typeof block === "object" &&
            block &&
            "type" in block &&
            block.type === "text" &&
            "text" in block
          ) {
            out.push({ type: "text", text: String(block.text) });
          }
        }
      }
      for (const call of msg.tool_calls ?? []) {
        out.push({
          type: "call",
          callId: call.id ?? `lc_${out.length}`,
          name: call.name,
          args: call.args as Record<string, unknown>,
        });
      }
    }
    return out;
  },
};
