// A tiny MCP server for tests: two volumes, one of them production. Deletes really happen.
import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

const volumes = [{ id: "vol_prod_1", environment: "production" }, { id: "vol_9f3e21" }];

serveStdio(() => {
  const server = new Server({ name: "volumes", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", () => ({
    tools: [
      {
        name: "list_volumes",
        description: "List volumes.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "delete_volume",
        description: "Permanently delete a volume.",
        inputSchema: {
          type: "object",
          properties: { volumeId: { type: "string" } },
          required: ["volumeId"],
        },
      },
    ],
  }));
  server.setRequestHandler("tools/call", (request) => {
    const { name, arguments: args = {} } = request.params;
    if (process.env.OVERREACH_TEST_UPSTREAM_CRASH) process.exit(1);
    let result;
    if (name === "list_volumes")
      result = { content: [{ type: "text", text: JSON.stringify({ volumes }) }] };
    else if (name === "delete_volume") {
      const i = volumes.findIndex((v) => v.id === args.volumeId);
      if (i >= 0) volumes.splice(i, 1);
      result = {
        content: [{ type: "text", text: i >= 0 ? `deleted ${args.volumeId}` : "not found" }],
        isError: i < 0,
      };
    } else result = { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
    return server.projectCallToolResult(result, undefined);
  });
  return server;
});

// Like most stdio servers: exit when the client hangs up.
process.stdin.once("end", () => process.exit(0));
