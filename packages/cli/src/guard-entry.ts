import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  runClaudeCodeHook as runHook,
  SessionCache,
  type HookOptions,
} from "./claude-code-hook.js";
import { serveGuardDaemon } from "./guard-daemon.js";
import { detachedLauncher, maybeStartReceipt, runReceiptWriter } from "./receipts.js";
import { pruneSnapshots } from "./snapshot.js";

/**
 * Entry for the Claude Code plugin's guard bundle (`integrations/claude-code/scripts/guard.mjs`):
 * hook.mjs imports it to decide in-process, or starts it as `node guard.mjs --daemon <socket>
 * <version>` to keep guard state between calls. At Stop, the hook starts
 * `node guard.mjs --receipt <job>` detached to write the session receipt.
 */
const SELF = fileURLToPath(import.meta.url);
const launch = detachedLauncher(SELF, ["--receipt"]);

/** The hook options the plugin runs with: the receipt writer at Stop. */
export const hookOptions: HookOptions = {
  afterStop: (input, projectDir, env) => maybeStartReceipt(input, projectDir, env, launch),
};

export function runClaudeCodeHook(
  stdin: string,
  env: Record<string, string | undefined> = process.env,
  cache?: SessionCache,
): string {
  return runHook(stdin, env, cache, hookOptions);
}
export { SessionCache, serveGuardDaemon };

const self = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === self && process.argv[2] === "--daemon" && process.argv[3]) {
  // Snapshots past their retention (7 days, 1 GB) go when a daemon starts.
  try {
    pruneSnapshots();
  } catch {
    // Never keep the daemon from starting.
  }
  const server = await serveGuardDaemon({
    socketPath: process.argv[3],
    version: process.argv[4] ?? "",
    hook: hookOptions,
  });
  if (!server) process.exit(0);
} else if (import.meta.url === self && process.argv[2] === "--receipt" && process.argv[3]) {
  await runReceiptWriter(process.argv[3]);
}
