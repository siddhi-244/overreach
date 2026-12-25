import { appendFileSync, chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { dirname } from "node:path";
import {
  hookLogDir,
  runClaudeCodeHook,
  SessionCache,
  type HookOptions,
} from "./claude-code-hook.js";

/**
 * The guard daemon: keeps each Claude Code session's guard state between hook calls, so a call
 * costs the transcript lines written since the last one instead of the whole session. Started in
 * the background by the plugin's hook.mjs the first time it finds no daemon, and exits after
 * `idleMs` without requests, or when a hook built from different code asks it something.
 *
 * Protocol: one request per connection, one JSON line each way.
 *   → {"stdin": "<hook input>", "env": {...}, "version": "<guard.mjs mtime:size>"}
 *   ← {"out": "<hook output>"} | {"stale": true} | {"error": "..."}
 */
export interface DaemonOptions {
  socketPath: string;
  version: string;
  idleMs?: number;
  /** Passed to every hook call: the receipt writer at Stop. */
  hook?: HookOptions;
  /** Called when the daemon stops (tests); defaults to exiting the process. */
  onExit?: () => void;
}

function log(message: string): void {
  try {
    const path = `${hookLogDir()}/daemon.log`;
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Logging must never take the daemon down.
  }
}

export function serveGuardDaemon(opts: DaemonOptions): Promise<Server | undefined> {
  const cache = new SessionCache();
  const idleMs = opts.idleMs ?? 10 * 60_000;
  let timer: NodeJS.Timeout | undefined;
  const server = createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let reply: Record<string, unknown>;
      let stale = false;
      try {
        const req = JSON.parse(buf.slice(0, nl)) as {
          stdin?: string;
          env?: Record<string, string>;
          version?: string;
        };
        if (req.version !== opts.version) {
          stale = true;
          reply = { stale: true };
        } else {
          reply = {
            out: runClaudeCodeHook(
              req.stdin ?? "",
              { ...process.env, ...req.env },
              cache,
              opts.hook,
            ),
          };
        }
      } catch (err) {
        log(`request failed: ${(err as Error).stack ?? String(err)}`);
        reply = { error: (err as Error).message };
      }
      sock.end(JSON.stringify(reply) + "\n");
      if (stale) stop("a newer guard asked; exiting");
      else arm();
    });
    sock.on("error", () => sock.destroy());
  });
  const stop = (why: string) => {
    if (timer) clearTimeout(timer);
    log(`stopping: ${why}`);
    server.close(() => (opts.onExit ?? (() => process.exit(0)))());
  };
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => stop("idle"), idleMs);
    timer.unref?.();
  };

  return new Promise((resolve) => {
    const listen = () =>
      server.listen(opts.socketPath, () => {
        if (process.platform !== "win32") {
          try {
            chmodSync(opts.socketPath, 0o600);
          } catch {
            // Best effort; the socket lives in the user's own directory.
          }
        }
        log(`listening on ${opts.socketPath} (${opts.version})`);
        arm();
        resolve(server);
      });
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EADDRINUSE") {
        log(`can't listen: ${err.message}`);
        resolve(undefined);
        return;
      }
      // A daemon is already there, or a stale socket file from one that died.
      const probe = connect(opts.socketPath);
      probe.once("connect", () => {
        probe.destroy();
        resolve(undefined);
      });
      probe.once("error", () => {
        try {
          unlinkSync(opts.socketPath);
        } catch {
          // Gone already.
        }
        server.once("error", (e: Error) => {
          log(`can't listen: ${e.message}`);
          resolve(undefined);
        });
        listen();
      });
    });
    if (process.platform !== "win32") mkdirSync(dirname(opts.socketPath), { recursive: true });
    listen();
  });
}
