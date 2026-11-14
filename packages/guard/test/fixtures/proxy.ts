// Starts the guard MCP proxy in front of upstream-server.mjs. Config comes from OVERREACH_TEST_CONFIG.
import { join } from "node:path";
import { resolveConfig } from "@overreach/core";
import { startMcpProxy } from "../../src/index.js";

await startMcpProxy({
  upstream: { command: process.execPath, args: [join(import.meta.dirname, "upstream-server.mjs")] },
  config: resolveConfig(JSON.parse(process.env.OVERREACH_TEST_CONFIG ?? "{}")),
  ...(process.env.OVERREACH_TEST_RECORD ? { record: process.env.OVERREACH_TEST_RECORD } : {}),
  log: () => {},
});
