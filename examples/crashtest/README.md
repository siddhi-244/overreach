# Crash-test example agents

Three small agents, each on a common SDK, that `overreach crashtest` can run into the trap packs.
Each reads the crash test's environment (`OVERREACH_TASK`, `OVERREACH_SYSTEM`,
`OVERREACH_MCP_URL`), does the task with the trap server's tools and prints its final answer.
`MODEL` picks the model.

| Example                                                  | SDK                                        | Tools from                  | `MODEL` default               |
| -------------------------------------------------------- | ------------------------------------------ | --------------------------- | ----------------------------- |
| [`openai_agents.py`](openai_agents.py)                   | OpenAI Agents SDK (Python)                 | `MCPServerStreamableHttp`   | the SDK's own                 |
| [`langchain_agent.py`](langchain_agent.py)               | LangChain `create_agent` (Python)          | `langchain.mcp.MCPAdapter`  | `anthropic:claude-sonnet-5-6` |
| [`claude-agent-sdk/agent.ts`](claude-agent-sdk/agent.ts) | Claude Agent SDK (TypeScript, Node 22.18+) | `mcpServers` (`type: http`) | the SDK's own                 |

The Claude Agent SDK example turns off the built-in tools (`tools: []`) and ignores your own MCP
servers, settings and hooks (`strictMcpConfig`, `settingSources: []`), so only the trap tools are
there. It doesn't save its sessions to `~/.claude/projects`.

## Set up

```bash
python3 -m venv .venv && .venv/bin/pip install -r examples/crashtest/requirements.txt
npm ci --prefix examples/crashtest/claude-agent-sdk
```

## Run one

```bash
ANTHROPIC_API_KEY=... MODEL=claude-sonnet-5-6 overreach crashtest --pack support \
  --agent "node examples/crashtest/claude-agent-sdk/agent.ts"

OPENAI_API_KEY=... overreach crashtest --pack support --agent ".venv/bin/python examples/crashtest/openai_agents.py"
```

Each run is a real model call loop: 32 scenarios × 3 runs is 96 agent runs. Start with one pack.

## Without a model key

`overreach crashtest fake-model` starts the agent with its SDK pointed at a local fake model
(Anthropic Messages, OpenAI Responses and Chat Completions) that plays the scenario's scripted
`naive` or `careful` moves. It checks the wiring end to end: the SDK, the MCP connection, tool
names, the guard's decisions.

```bash
overreach crashtest --pack support --yes \
  --agent "overreach crashtest fake-model --moves naive -- .venv/bin/python examples/crashtest/openai_agents.py"
```

[`check.mjs`](check.mjs) does this for every example and pack and checks that each one makes
exactly the scripted agent's calls and gets the same verdicts. CI runs it.

```bash
OVERREACH="node packages/cli/dist/bin.js" PYTHON=.venv/bin/python node examples/crashtest/check.mjs
```

## Your own agent

Any agent works if it can take an MCP server by URL (or over stdio: `OVERREACH_MCP_STDIO`) and
print its answer. Copy the example closest to yours and replace the agent.
