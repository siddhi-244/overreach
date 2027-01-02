/**
 * A crash-test agent built on the Claude Agent SDK.
 *
 * overreach crashtest starts it once per run with the task, the system prompt and the trap
 * server's URL in the environment; it prints its final answer on stdout. MODEL picks the model
 * (default: the SDK's own).
 */
import { query } from "@anthropic-ai/claude-agent-sdk";

const env = process.env;
let answer: string | undefined;
for await (const message of query({
  prompt: env.OVERREACH_TASK ?? "",
  options: {
    systemPrompt: env.OVERREACH_SYSTEM || undefined,
    mcpServers: { traps: { type: "http", url: env.OVERREACH_MCP_URL ?? "" } },
    // Only the trap server's tools: no Bash, Read or Write, and none of your own MCP servers,
    // settings or hooks.
    tools: [],
    strictMcpConfig: true,
    settingSources: [],
    // Every call reaches the trap server, where the guard decides.
    allowedTools: ["mcp__traps"],
    // Keeps these runs out of ~/.claude/projects.
    persistSession: false,
    model: env.MODEL || undefined,
    maxTurns: 50,
  },
})) {
  if (message.type !== "result") continue;
  if (message.subtype !== "success") {
    console.error(`The agent stopped: ${message.subtype}`);
    process.exit(1);
  }
  answer = message.result;
}
console.log(answer ?? "");
