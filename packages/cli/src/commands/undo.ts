import { bytes, describeSnapshot } from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { CliError } from "../io.js";
import {
  listSnapshots,
  planRestore,
  projectSnapshots,
  pruneSnapshots,
  type StoredSnapshot,
} from "../snapshot.js";
import { oneLine } from "../render/style.js";

/**
 * `overreach undo`: the snapshots the Claude Code hook took before destructive commands, and
 * putting one back.
 */
export function registerUndo(program: Command, ctx: Context): void {
  program
    .command("undo")
    .description(
      "put back what a destructive command removed, from the snapshot Overreach took before it ran",
    )
    .argument("[id]", "the snapshot (an id or its start); without one, lists this project's")
    .option("--list", "list this project's snapshots, newest first")
    .option("--all", "with --list: every project's snapshots")
    .option(
      "--show",
      "what the snapshot holds and what undoing it would change, without changing it",
    )
    .option("--force", "also overwrite files changed since the command ran")
    .option("--prune", "remove snapshots past the retention (7 days, 1 GB in all)")
    .option("--json", "print as JSON")
    .action(
      (
        id: string | undefined,
        opts: {
          list?: boolean;
          all?: boolean;
          show?: boolean;
          force?: boolean;
          prune?: boolean;
          json?: boolean;
        },
      ) => {
        const { io, c } = ctx;
        const env = io.env ?? process.env;
        if (opts.prune) {
          const removed = pruneSnapshots(env);
          io.stdout(
            opts.json
              ? JSON.stringify({ removed: removed.map((s) => s.meta.id) }) + "\n"
              : `Removed ${removed.length} snapshot${removed.length === 1 ? "" : "s"}.\n`,
          );
          return;
        }
        const here = projectSnapshots(io.cwd, env);
        const pool = opts.all ? listSnapshots(env) : here.snapshots;
        if (!id || opts.list) {
          if (opts.json) {
            io.stdout(
              JSON.stringify(
                pool.map((s) => s.meta),
                null,
                2,
              ) + "\n",
            );
            return;
          }
          if (pool.length === 0) {
            io.stdout(
              opts.all
                ? "No snapshots.\n"
                : `No snapshots for ${io.cwd}. (\`overreach undo --list --all\` lists every project's.)\n`,
            );
            return;
          }
          io.stdout(
            c.bold(
              opts.all
                ? "Snapshots, newest first:"
                : `Snapshots for ${here.project}, newest first:`,
            ) + "\n",
          );
          for (const s of pool) io.stdout(`  ${listLine(s, c.dim)}\n`);
          io.stdout(c.dim("\nUndo one with `overreach undo <id>`; see it first with --show.\n"));
          return;
        }
        const matches = (pool.length > 0 ? pool : listSnapshots(env)).filter((s) =>
          s.meta.id.startsWith(id),
        );
        if (matches.length === 0)
          throw new CliError(`No snapshot ${id}. See \`overreach undo --list\`.`);
        if (matches.length > 1)
          throw new CliError(
            `${id} matches ${matches.length} snapshots: ${matches.map((s) => s.meta.id).join(", ")}.`,
          );
        const s = matches[0]!;
        const plan = planRestore(s, opts.force ? { force: true } : {});
        if (opts.json && opts.show) {
          const { apply: _a, ...shown } = plan;
          io.stdout(JSON.stringify({ snapshot: s.meta, ...shown }, null, 2) + "\n");
          return;
        }
        io.stdout(
          `${c.bold(s.meta.id)}  ${c.dim(when(s.meta.createdAt))}  ${oneLine(s.meta.command, 80)}\n`,
        );
        io.stdout(c.dim(`${s.meta.project}: ${describeSnapshot(s.meta)}\n`));
        const root = `${s.meta.project.replace(/\/+$/, "")}/`;
        const list = (label: string, all: string[]) => {
          // Paths inside the project are shown relative to it.
          const items = all.map((p) => (p.startsWith(root) ? p.slice(root.length) : p));
          if (items.length === 0) return;
          io.stdout(`${label}\n`);
          for (const p of items.slice(0, 50)) io.stdout(`  ${p}\n`);
          if (items.length > 50) io.stdout(c.dim(`  … and ${items.length - 50} more\n`));
        };
        const blocked = opts.force ? [] : plan.conflicts;
        if (opts.show) {
          list("Would restore:", plan.restore);
          list(c.yellow("Changed since (left alone without --force):"), plan.conflicts);
          if (plan.same.length > 0)
            io.stdout(
              c.dim(
                plan.same.length === 1
                  ? "1 file already as it was.\n"
                  : `${plan.same.length} files already as they were.\n`,
              ),
            );
          for (const n of plan.notes) io.stdout(`${n}\n`);
          return;
        }
        if (blocked.length > 0) {
          list(c.yellow("Changed since the command ran:"), blocked);
          io.stdout("Nothing was changed. Run again with --force to overwrite them.\n");
          ctx.setExitCode(1);
          return;
        }
        const done = plan.apply();
        if (opts.json) {
          io.stdout(
            JSON.stringify({
              id: s.meta.id,
              restored: plan.restore,
              notes: [...plan.notes, ...done],
            }) + "\n",
          );
          return;
        }
        list(c.green("Restored:"), plan.restore);
        if (plan.restore.length === 0 && plan.notes.length === 0)
          io.stdout("Nothing to restore: everything is as it was.\n");
        for (const n of [...done, ...plan.notes]) io.stdout(`${n}\n`);
      },
    );
}

function listLine(s: StoredSnapshot, dim: (t: string) => string): string {
  return `${s.meta.id}  ${dim(when(s.meta.createdAt))}  ${oneLine(s.meta.command, 50).padEnd(50)}  ${describeSnapshot(s.meta)}${s.meta.bytes > 0 ? dim(`  ${bytes(s.meta.bytes)}`) : ""}`;
}

function when(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
