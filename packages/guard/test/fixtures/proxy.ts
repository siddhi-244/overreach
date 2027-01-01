// Starts the guard MCP proxy in front of upstream-server.mjs. Config comes from OVERREACH_TEST_CONFIG;
// OVERREACH_TEST_CONFIRM_WEBHOOK asks that webhook about confirms; OVERREACH_TEST_ASK_MS shortens the
// wait for an elicitation answer; the rest of the env reaches the
// upstream (OVERREACH_TEST_UPSTREAM_CRASH makes it exit on a call). OVERREACH_TEST_UPSTREAM picks
// another server in this folder.
import { join } from "node:path";
import { resolveConfig } from "@overreach/core";
import { startMcpProxy, webhookNotifier } from "../../src/index.js";

const webhook = process.env.OVERREACH_TEST_CONFIRM_WEBHOOK;
await startMcpProxy({
  upstream: {
    command: process.execPath,
    args: [join(import.meta.dirname, process.env.OVERREACH_TEST_UPSTREAM ?? "upstream-server.mjs")],
    env: process.env as Record<string, string>,
  },
  config: resolveConfig(JSON.parse(process.env.OVERREACH_TEST_CONFIG ?? "{}")),
  ...(process.env.OVERREACH_TEST_RECORD ? { record: process.env.OVERREACH_TEST_RECORD } : {}),
  ...(webhook
    ? { onConfirm: "ask" as const, notifier: webhookNotifier(webhook, { timeoutMs: 1000 }) }
    : {}),
  ...(process.env.OVERREACH_TEST_ASK_MS
    ? { askTimeoutMs: Number(process.env.OVERREACH_TEST_ASK_MS) }
    : {}),
  log: () => {},
});
