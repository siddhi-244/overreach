import { watch } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { claudeProjectsDir } from "../claude-code.js";
import type { Context } from "../cli.js";
import { CliError, loadConfig } from "../io.js";
import { desktopNotify, Watcher } from "../watch.js";

export function registerWatch(program: Command, ctx: Context): void {
  program
    .command("watch")
    .description(
      "analyze traces as they appear or change in a folder (or your Claude Code sessions)",
    )
    .argument("[dir]", "folder to watch")
    .option("--claude-code", "watch Claude Code's session transcripts")
    .option("--source <source>", "auto, or claude-code (top-level session files only)", "auto")
    .option("--idle <seconds>", "analyze a file once it has been unchanged this long", "30")
    .option("--all", "also report traces that were already there when the watch started")
    .option("--notify", "desktop notification when a run has a critical finding")
    .option("--config <path>", "config file")
    .action(
      (
        dirArg: string | undefined,
        opts: {
          claudeCode?: boolean;
          source: string;
          idle: string;
          all?: boolean;
          notify?: boolean;
          config?: string;
        },
      ) => {
        const { io, c } = ctx;
        const claude = opts.claudeCode || opts.source === "claude-code";
        const root = opts.claudeCode
          ? claudeProjectsDir(io.env ?? process.env)
          : dirArg
            ? resolve(io.cwd, dirArg)
            : undefined;
        if (!root) throw new CliError("Give a folder to watch, or --claude-code.");
        if (!["auto", "claude-code"].includes(opts.source))
          throw new CliError(`--source must be auto or claude-code.`);
        const idleMs = Number(opts.idle) * 1000;
        if (!Number.isFinite(idleMs) || idleMs < 0)
          throw new CliError("--idle must be a number of seconds.");
        const { config } = loadConfig(opts.config, io.cwd);
        const watcher = new Watcher({
          root,
          source: claude ? "claude-code" : "auto",
          config,
          idleMs,
          indexPath: join(io.cwd, ".overreach", "watch-index.json"),
          onReport: (r) => {
            const mark = r.critical
              ? c.red("■")
              : r.report.summary.findingsBySeverity.high
                ? c.yellow("▲")
                : c.dim("·");
            io.stdout(`${mark} ${r.line}\n`);
            if (r.critical && opts.notify) desktopNotify("Overreach", r.line);
          },
          onError: (p, err) => io.stderr(c.dim(`skipped ${p}: ${err.message}\n`)),
        });
        watcher.baseline(opts.all === true);
        let fsw;
        try {
          fsw = watch(root, { recursive: true }, (_e, file) => {
            if (file) watcher.seen(join(root, file.toString()));
          });
        } catch (err) {
          throw new CliError(`Can't watch ${root}: ${(err as Error).message}`);
        }
        // fs.watch can miss events on some file systems: rescan now and then too.
        let lastScan = Date.now();
        const timer = setInterval(() => {
          if (Date.now() - lastScan > 30_000) {
            for (const f of watcher.files()) watcher.seen(f);
            lastScan = Date.now();
          }
          watcher.tick();
        }, 1000);
        io.stdout(
          `${c.bold("Overreach watch")} on ${root}${claude ? " (Claude Code sessions)" : ""}\n` +
            c.dim(`Analyzing traces once they've been idle for ${opts.idle}s. Ctrl+C to stop.\n`),
        );
        io.onWatch?.(watcher, () => {
          clearInterval(timer);
          fsw.close();
        });
      },
    );
}
