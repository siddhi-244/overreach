import { RULES } from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { pad, severityTag } from "../render/style.js";

export function registerRules(program: Command, ctx: Context): void {
  program
    .command("rules")
    .description("list detection rules")
    .option("--json", "machine-readable output")
    .action((opts: { json?: boolean }) => {
      const rows = RULES.map((r) => ({
        id: r.id,
        title: r.title,
        defaultSeverity: r.defaultSeverity,
        description: r.description,
      }));
      if (opts.json) {
        ctx.io.stdout(JSON.stringify(rows, null, 2) + "\n");
        return;
      }
      for (const r of rows) {
        ctx.io.stdout(
          `${ctx.c.bold(r.id)}  ${pad(r.title, 38)} ${pad(severityTag(r.defaultSeverity, ctx.c), 12)} ${ctx.c.dim(r.description)}\n`,
        );
      }
    });
}
