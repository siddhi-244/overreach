import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { serveGuardDaemon } from "./guard-daemon.js";

/**
 * Entry for the Claude Code plugin's guard bundle (`integrations/claude-code/scripts/guard.mjs`):
 * hook.mjs imports it to decide in-process, or starts it as `node guard.mjs --daemon <socket>
 * <version>` to keep guard state between calls.
 */
export { runClaudeCodeHook, SessionCache } from "./claude-code-hook.js";
export { serveGuardDaemon } from "./guard-daemon.js";

const self = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === self && process.argv[2] === "--daemon" && process.argv[3]) {
  const server = await serveGuardDaemon({
    socketPath: process.argv[3],
    version: process.argv[4] ?? "",
  });
  if (!server) process.exit(0);
}
