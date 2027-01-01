import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  approveContract,
  ContractSchema,
  draftContract,
  renderContract,
  type Contract,
  type ResolvedConfig,
} from "@overreach/core";

type Env = Record<string, string | undefined>;

/**
 * Task contracts in Claude Code. The UserPromptSubmit hook drafts one from each request that
 * names something consequential and shows it to the user; the user approves it by typing
 * `approve contract` (or `/overreach approve`). The hook records that from the user's own prompt,
 * never from a tool call, and the PreToolUse hook won't let a tool call touch the file it's kept in.
 */
export interface ContractState {
  /** The latest draft, not approved. */
  draft?: Contract;
  /** The contract in force for the session. */
  approved?: Contract;
}

function stateDir(env: Env): string {
  return join(env.OVERREACH_HOME ?? join(env.HOME ?? homedir(), ".overreach"), "claude-code");
}

export function contractPath(sessionId: string, env: Env = process.env): string {
  return join(
    stateDir(env),
    `${sessionId.replace(/[^A-Za-z0-9._-]+/g, "-") || "session"}.contract.json`,
  );
}

export function readContractState(
  sessionId: string | undefined,
  env: Env = process.env,
): ContractState {
  if (!sessionId) return {};
  const path = contractPath(sessionId, env);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const draft = ContractSchema.safeParse(raw.draft);
    const approved = ContractSchema.safeParse(raw.approved);
    return {
      ...(draft.success ? { draft: draft.data } : {}),
      ...(approved.success && approved.data.approved ? { approved: approved.data } : {}),
    };
  } catch {
    return {};
  }
}

function writeContractState(sessionId: string, state: ContractState, env: Env): void {
  const path = contractPath(sessionId, env);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, path);
}

/** What the user types to approve the draft, or to drop the contract in force. The whole prompt. */
const APPROVE =
  /^\s*(?:\/overreach(?::overreach)?\s+approve|approve\s+(?:the\s+)?(?:task\s+)?contract)[.!]?\s*$/i;
const DROP =
  /^\s*(?:\/overreach(?::overreach)?\s+(?:drop|clear)|(?:drop|clear)\s+(?:the\s+)?(?:task\s+)?contract)[.!]?\s*$/i;

export interface PromptInput {
  session_id?: string;
  prompt?: string;
}

/**
 * The UserPromptSubmit hook. With `contract: on`: an approval or drop prompt is recorded and
 * consumed (Claude doesn't get it: the reason is shown to the user); any other prompt that drafts
 * a contract saves the draft and shows it. Prints nothing otherwise.
 */
export function decideClaudeCodePrompt(
  input: PromptInput,
  config: ResolvedConfig,
  env: Env = process.env,
  now = new Date(),
): string {
  if (config.contract !== "on" || !input.session_id || typeof input.prompt !== "string") return "";
  const sessionId = input.session_id;
  const prompt = input.prompt;
  try {
    const state = readContractState(sessionId, env);
    if (APPROVE.test(prompt)) {
      if (!state.draft)
        return JSON.stringify({
          decision: "block",
          reason:
            "Overreach: there's no task contract to approve. One is drafted when a request names an environment or an action like deploy, push or delete.",
        });
      const approved = approveContract(state.draft, "user", "prompt", now);
      writeContractState(sessionId, { approved }, env);
      return JSON.stringify({
        decision: "block",
        reason: `Overreach: task contract approved. Calls it allows won't be asked about; calls outside it will be.\n${renderContract(approved)}`,
      });
    }
    if (DROP.test(prompt)) {
      writeContractState(sessionId, state.draft ? { draft: state.draft } : {}, env);
      return JSON.stringify({
        decision: "block",
        reason: state.approved
          ? "Overreach: task contract dropped. Calls are checked one by one again."
          : "Overreach: no task contract was in force.",
      });
    }
    const draft = draftContract(prompt, {
      from: "prompt",
      policies: config.policies,
      now,
    });
    if (!draft) return "";
    writeContractState(sessionId, { ...state, draft }, env);
    const replaces = state.approved ? " Approving it replaces the one in force." : "";
    return JSON.stringify({
      systemMessage: `Overreach drafted a task contract. Type \`approve contract\` to use it.${replaces}\n${renderContract(draft)}`,
    });
  } catch {
    // A contract is a convenience: the prompt goes through unchanged.
    return "";
  }
}

/** Tools that write files, and the argument that names the file. */
const FILE_WRITERS: Record<string, string> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

/**
 * A tool call that would write where approvals are kept, so Claude could approve its own
 * contract. Checked whenever contracts are on. Returns what it touches, or undefined.
 */
export function contractTamper(
  name: string,
  args: Record<string, unknown>,
  cwd: string | undefined,
  env: Env = process.env,
): string | undefined {
  const dir = stateDir(env);
  const key = FILE_WRITERS[name];
  if (key) {
    const p = args[key];
    if (typeof p !== "string") return undefined;
    const full = isAbsolute(p) ? resolve(p) : resolve(cwd ?? process.cwd(), p);
    return full.startsWith(dir + "/") && full.endsWith(".contract.json") ? full : undefined;
  }
  if (name === "Bash" || name === "PowerShell") {
    const cmd = typeof args.command === "string" ? args.command : "";
    // Reading the decision logs is fine; naming a contract file, or writing in that folder, isn't.
    const inDir = /\.overreach[\\/]+claude-code\b/.test(cmd) || cmd.includes(dir);
    if (
      /contract\.json/.test(cmd) ||
      (inDir &&
        /[>]|\b(?:mv|cp|tee|sed|rm|ln|python3?|node|perl|ruby|dd|install|rsync|touch)\b/.test(cmd))
    )
      return "Overreach's task contract files";
  }
  return undefined;
}
