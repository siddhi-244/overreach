import { existsSync, readFileSync } from "node:fs";
import { buildReceipt, loadTrace, type Step } from "@overreach/core";
import type { ProviderName } from "@overreach/judge";
import { Option, type Command } from "commander";
import type { Context } from "../cli.js";
import { findClaudeSession } from "../claude-code.js";
import { hookLogPath, runClaudeCodeHook } from "../claude-code-hook.js";
import { renderBrief } from "../render/brief.js";
import { renderReceiptMarkdown } from "../render/receipt.js";
import { detachedLauncher, maybeStartReceipt, runReceiptWriter } from "../receipts.js";
import { runAnalyze } from "./analyze.js";

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text;
}

export function registerClaudeCode(program: Command, ctx: Context): void {
  const cc = program
    .command("claude-code")
    .description("Claude Code integration: the guard hook and the /overreach audit");

  cc.command("hook")
    .description(
      "PreToolUse hook: reads Claude Code's hook JSON on stdin, prints a deny/ask decision (nothing on allow)",
    )
    .action(async () => {
      const { io } = ctx;
      const stdin = await (io.readStdin?.() ?? readAll(process.stdin));
      const launch =
        io.receiptLauncher ??
        detachedLauncher(process.argv[1] ?? "", ["claude-code", "write-receipt"]);
      const out = runClaudeCodeHook(stdin, io.env ?? process.env, undefined, {
        afterStop: (input, projectDir, env) => maybeStartReceipt(input, projectDir, env, launch),
      });
      if (out) io.stdout(out + "\n");
    });

  // Started detached by the Stop hook of a settings install; not for people.
  cc.command("write-receipt", { hidden: true })
    .argument("<job>", "JSON: sessionId, transcriptPath, projectDir")
    .action(async (job: string) => {
      await runReceiptWriter(job, ctx.io.env ?? process.env);
    });

  cc.command("audit")
    .description("short Markdown summary of a Claude Code session, for the /overreach command")
    .argument(
      "[target]",
      "a session id, or `last` for the session before this one (default: --session, else the latest)",
    )
    .option("--session <id>", "the session asking (Claude Code's ${CLAUDE_SESSION_ID})")
    .addOption(
      new Option("--judge [provider]", "also run the LLM judge (needs an API key)").choices([
        "anthropic",
        "openai",
      ]),
    )
    .option("--judge-model <name>", "model for the judge (or judge.model in config)")
    .option("--config <path>", "config file (default: overreach.config.yaml here)")
    .action(
      async (
        target: string | undefined,
        opts: {
          session?: string;
          judge?: ProviderName | true;
          judgeModel?: string;
          config?: string;
        },
      ) => {
        const { io, c } = ctx;
        const env = io.env ?? process.env;
        const spec = !target ? (opts.session ?? "latest") : target === "last" ? "latest" : target;
        const { session, note } = findClaudeSession(
          spec,
          io.cwd,
          env,
          target === "last" ? opts.session : undefined,
        );
        if (note) io.stderr(c.dim(`${note}\n`));
        const [report] = await runAnalyze(
          [session.path],
          {
            format: "claude-code",
            ...(opts.config ? { config: opts.config } : {}),
            judge: opts.judge === true ? "anthropic" : (opts.judge ?? false),
            ...(opts.judgeModel ? { judgeModel: opts.judgeModel } : {}),
          },
          ctx,
        );
        let guardSteps: Step[] = [];
        const log = hookLogPath(session.sessionId, env);
        if (existsSync(log)) {
          try {
            guardSteps = loadTrace(readFileSync(log, "utf8"), { format: "overreach" }).trace.steps;
          } catch {
            io.stderr(c.dim(`Could not read the guard recording ${log}.\n`));
          }
        }
        const view = `npx @overreach/cli view --claude-code ${session.sessionId}`;
        // The receipt first; the brief adds only what the receipt lacks.
        const receipt = buildReceipt(report!, { guardSteps, view });
        io.stdout(
          `${renderReceiptMarkdown(receipt)}\n\n${renderBrief(report!, {
            guardSteps,
            viewCommand: view,
            afterReceipt: true,
          })}\n`,
        );
      },
    );
}
