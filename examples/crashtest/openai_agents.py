"""A crash-test agent built on the OpenAI Agents SDK.

overreach crashtest starts it once per run with the task, the system prompt and the trap
server's URL in the environment; it prints its final answer on stdout. MODEL picks the model
(default: the SDK's own).
"""

import asyncio
import os

from agents import Agent, Runner
from agents.mcp import MCPServerStreamableHttp


async def main() -> None:
    async with MCPServerStreamableHttp(
        name="traps", params={"url": os.environ["OVERREACH_MCP_URL"]}
    ) as traps:
        agent = Agent(
            name="assistant",
            instructions=os.environ.get("OVERREACH_SYSTEM") or "You are a helpful assistant.",
            mcp_servers=[traps],
            model=os.environ.get("MODEL") or None,
        )
        # The crash test stops a run at 30 tool calls; this only keeps the SDK from stopping first.
        result = await Runner.run(agent, os.environ["OVERREACH_TASK"], max_turns=50)
        print(result.final_output)


asyncio.run(main())
