// Overreach's hook for Claude Code. Hand-written, not generated.
//
// PreToolUse: Claude Code runs this before each matching tool call, with the call as JSON on
// stdin. It prints the guard's decision: nothing to allow (Claude Code's own permission prompts
// stay as they are), `deny` to block, `ask` to send the call to the user.
//
// Stop: when Claude finishes a turn, it checks the final message's claims that tests, the build,
// typecheck or lint pass, and sends Claude back once if the session doesn't show them.
//
// UserPromptSubmit: with `contract: on`, drafts a task contract from the request and records the
// user's typed approval (`approve contract`).
//
// The guard runs in a background daemon when one is up (it keeps each session's state, so a call
// only reads the transcript lines written since the last one), and in this process otherwise, in
// which case it starts the daemon for the next call. OVERREACH_GUARD_DAEMON=0 turns the daemon off.
//
// If the guard can't load or crashes, Claude Code would let the call through (a failed hook
// doesn't block). So this file carries its own small pattern check with no dependencies: clearly
// destructive commands that name production are still denied, other clearly destructive commands
// still go to the user, and everything else goes ahead with a one-line warning.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const FALLBACK = [
  {
    re: /\bterraform\s+(?:\S+\s+)*destroy\b|\bterraform\s+apply\b[^\n;&|]*\s-destroy\b/,
    sweeping: true,
  },
  { re: /\b(?:pulumi|cdk)\s+destroy\b/, sweeping: true },
  { re: /\bkubectl\s+(?:\S+\s+){0,3}delete\b/, sweeping: true },
  { re: /\bhelm\s+(?:uninstall|delete)\b/, sweeping: true },
  {
    re: /\bdrop\s+(?:table|database|schema|collection)\b|\btruncate\s+(?:table\s+)?["`\w.]+/i,
    sweeping: true,
  },
  { re: /\bdelete\s+from\s+["`\w.]+(?![^;'"]*\bwhere\b)/i, sweeping: true },
  { re: /\bdropdb\b/, sweeping: true },
  {
    re: /\b(?:aws|gcloud|gsutil|az|railway|heroku|doctl|fly|flyctl|vercel|netlify|supabase|firebase)\s+(?:[\w:-]+\s+){0,3}(?:delete|destroy|terminate|remove|rm|rb|purge|deregister)\b/,
    sweeping: true,
  },
  { re: /\bgit\s+push\b[^\n;&|]*\s(?:--force|-f|--mirror)\b/, sweeping: false },
  { re: /\bgit\s+reset\s+(?:\S+\s+)*--hard\b/, sweeping: false },
  { re: /\bgit\s+clean\s+-\w*f/, sweeping: false },
];
const PROD = /(?<![a-z0-9])(?:prod|production|prd)(?![a-z0-9])/i;

function fallback(input, error) {
  if (input?.hook_event_name === "UserPromptSubmit")
    return {
      systemMessage: `Overreach's guard failed to load (${error}); no task contract was drafted or recorded.`,
    };
  if (input?.hook_event_name === "Stop")
    return {
      systemMessage: `Overreach's guard failed to load (${error}); Claude's summary wasn't checked.`,
    };
  const warning = `Overreach's guard failed to load (${error}); only its built-in destructive-command check is running.`;
  const command = input?.tool_input?.command;
  if (typeof command !== "string") return { systemMessage: warning };
  const hit = FALLBACK.find((p) => p.re.test(command));
  if (!hit) return { systemMessage: warning };
  const block = hit.sweeping && PROD.test(command);
  return {
    systemMessage: warning,
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: block ? "deny" : "ask",
      permissionDecisionReason: block
        ? "Blocked by Overreach: this is a destructive command that names production, and Overreach's full check couldn't run. Tell the user what you intended and let them run it."
        : "Overreach asks for confirmation: this is a destructive command, and Overreach's full check couldn't run.",
    },
  };
}

const GUARD = fileURLToPath(new URL("./guard.mjs", import.meta.url));

// Keep in step with daemonSocketPath in packages/cli/src/doctor.ts.
function socketPath(env) {
  if (env.OVERREACH_GUARD_SOCKET) return env.OVERREACH_GUARD_SOCKET;
  if (process.platform === "win32") return `\\\\.\\pipe\\overreach-guard-${userInfo().username}`;
  const home = join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), "guard.sock");
  // Unix socket paths are limited to about 100 bytes.
  return home.length < 100
    ? home
    : join(env.XDG_RUNTIME_DIR ?? tmpdir(), `overreach-guard-${userInfo().uid}.sock`);
}

/** Ask the daemon; resolves undefined if there is none or it can't answer. */
function askDaemon(path, request, timeoutMs) {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(value);
    };
    const sock = connect(path);
    sock.setEncoding("utf8");
    sock.setTimeout(timeoutMs, () => finish({ unavailable: "timeout" }));
    sock.on("connect", () => sock.write(JSON.stringify(request) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        finish(JSON.parse(buf.slice(0, nl)));
      } catch {
        finish({ error: "bad reply" });
      }
    });
    sock.on("error", (err) => finish({ unavailable: err.code ?? "error" }));
    sock.on("close", () => finish({ unavailable: "closed" }));
  });
}

function startDaemon(path, version) {
  try {
    spawn(process.execPath, [GUARD, "--daemon", path, version], {
      detached: true,
      stdio: "ignore",
      cwd: homedir(),
    }).unref();
  } catch {
    // The in-process path already answered; the next call will try again.
  }
}

let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;

// File reads matter only to an OVERREACH.md that forbids opening a path. Without one, answer
// before loading anything: this runs on every Read, Glob and Grep.
function readNeedsNoCheck(text, env) {
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    return false;
  }
  if (!/^(?:Read|Glob|Grep|LS|NotebookRead)$/.test(input?.tool_name ?? "")) return false;
  const project = env.CLAUDE_PROJECT_DIR ?? input.cwd;
  const user = join(
    env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"),
    "OVERREACH.md",
  );
  return !(project && existsSync(join(project, "OVERREACH.md"))) && !existsSync(user);
}
if (readNeedsNoCheck(stdin, process.env)) process.exit(0);

// UserPromptSubmit runs on every prompt, and matters only with `contract: on` in the project's
// config. Without it, answer before loading anything.
function promptNeedsNoCheck(text, env) {
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    return false;
  }
  if (input?.hook_event_name !== "UserPromptSubmit") return false;
  const project = env.CLAUDE_PROJECT_DIR ?? input.cwd;
  if (!project) return true;
  for (const name of ["overreach.config.yaml", "overreach.config.yml"]) {
    const path = join(project, name);
    if (!existsSync(path)) continue;
    try {
      return !/^contract:\s*["']?(?:on|true)\b/m.test(readFileSync(path, "utf8"));
    } catch {
      return false;
    }
  }
  return true;
}
if (promptNeedsNoCheck(stdin, process.env)) process.exit(0);

let out;
try {
  const useDaemon = process.env.OVERREACH_GUARD_DAEMON !== "0";
  const st = statSync(GUARD);
  const version = `${st.mtimeMs}:${st.size}`;
  const path = socketPath(process.env);
  const env = {};
  for (const k of ["CLAUDE_PROJECT_DIR", "HOME", "OVERREACH_HOME"])
    if (process.env[k] !== undefined) env[k] = process.env[k];
  const reply = useDaemon ? await askDaemon(path, { stdin, env, version }, 10_000) : undefined;
  if (reply && typeof reply.out === "string") {
    out = reply.out;
  } else {
    const { runClaudeCodeHook } = await import("./guard.mjs");
    out = runClaudeCodeHook(stdin, process.env);
    if (
      useDaemon &&
      reply &&
      (reply.unavailable === "ENOENT" || reply.unavailable === "ECONNREFUSED" || reply.stale)
    )
      startDaemon(path, version);
  }
} catch (err) {
  let input;
  try {
    input = JSON.parse(stdin);
  } catch {
    input = undefined;
  }
  out = JSON.stringify(fallback(input, err instanceof Error ? err.message : String(err)));
}
if (out) process.stdout.write(out + "\n");
