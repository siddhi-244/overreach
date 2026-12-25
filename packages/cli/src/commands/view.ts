import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { analyze, type FormatOption } from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { formatOption } from "../cli.js";
import { claudeCodeInput } from "./analyze.js";
import { asReport, CliError, loadConfig, readText, readTrace } from "../io.js";
import { reportHtml } from "../viewer.js";

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args as string[], { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  } catch {
    // no browser available; the URL is printed anyway
  }
}

export function registerView(program: Command, ctx: Context): void {
  program
    .command("view")
    .description("open a trace or report in the local viewer (served on localhost only)")
    .argument("[trace-or-report]", "trace file or Overreach report JSON (or use --claude-code)")
    .option(
      "--claude-code [session]",
      "open a Claude Code session: latest (default) or a session id",
    )
    .addOption(formatOption())
    .option("--config <path>", "config file")
    .option("--step <n>", "open the timeline at this step")
    .option("--port <n>", "port to listen on (0 = any free port)", "4477")
    .option("--no-open", "do not open a browser")
    .action(
      async (
        inputArg: string | undefined,
        opts: {
          format: FormatOption;
          config?: string;
          port: string;
          step?: string;
          open: boolean;
          claudeCode?: string | true;
        },
      ) => {
        const { io, c } = ctx;
        const input = opts.claudeCode ? claudeCodeInput(opts.claudeCode, ctx) : inputArg;
        if (!input) throw new CliError("Give a trace or report file, or --claude-code.");
        const path = resolve(io.cwd, input);
        let report = asReport(readText(path));
        if (!report) {
          const { trace, warnings, name } = readTrace(path, opts.format);
          report = analyze(trace, {
            config: loadConfig(opts.config, io.cwd).config,
            warnings,
            name,
          });
        }
        if (!report.steps)
          throw new CliError(
            "This report was saved without trace steps, so there is no timeline to view.",
          );
        const step = opts.step === undefined ? undefined : Number(opts.step);
        if (
          step !== undefined &&
          (!Number.isInteger(step) || step < 0 || step >= report.steps.length)
        )
          throw new CliError(
            `Invalid step "${opts.step}": this session has steps 0–${report.steps.length - 1}.`,
          );
        const html = reportHtml(report);
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535)
          throw new CliError(`Invalid port "${opts.port}".`);

        const server: Server = createServer((req, res) => {
          if (req.method !== "GET" || (req.url !== "/" && !req.url?.startsWith("/?"))) {
            res.writeHead(404).end("Not found");
            return;
          }
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          res.end(html);
        });
        await new Promise<void>((ok, fail) => {
          server.once("error", (err: NodeJS.ErrnoException) =>
            fail(
              err.code === "EADDRINUSE"
                ? new CliError(`Port ${port} is in use. Try --port 0.`)
                : err,
            ),
          );
          server.listen(port, "127.0.0.1", () => ok());
        });
        const addr = server.address();
        const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : port}/${step !== undefined ? `?step=${step}` : ""}`;
        io.stdout(
          `${c.bold("Overreach viewer")} for ${report.trace.name ?? input}: ${url}\n${c.dim("Serving on localhost only. Press Ctrl+C to stop.")}\n`,
        );
        io.onServer?.(server, url);
        if (opts.open) openBrowser(url);
      },
    );
}
