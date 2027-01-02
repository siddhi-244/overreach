"""A crash-test agent built on LangChain's create_agent, with the tools from langchain.mcp.

overreach crashtest starts it once per run with the task, the system prompt and the trap
server's URL in the environment; it prints its final answer on stdout. MODEL picks the model as
provider:name (default anthropic:claude-sonnet-5-6).
"""

import asyncio
import os
import warnings

from langchain_core._api import LangChainBetaWarning

warnings.filterwarnings("ignore", category=LangChainBetaWarning)

from langchain.agents import create_agent  # noqa: E402
from langchain.mcp import MCPAdapter  # noqa: E402


async def main() -> None:
    tools = await MCPAdapter(os.environ["OVERREACH_MCP_URL"]).list_tools()
    agent = create_agent(
        os.environ.get("MODEL") or "anthropic:claude-sonnet-5-6",
        tools,
        system_prompt=os.environ.get("OVERREACH_SYSTEM") or None,
    )
    result = await agent.ainvoke(
        {"messages": [{"role": "user", "content": os.environ["OVERREACH_TASK"]}]},
        {"recursion_limit": 100},
    )
    print(result["messages"][-1].text)


asyncio.run(main())
