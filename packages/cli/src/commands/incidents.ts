import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadIncident,
  RECONSTRUCTION_DISCLAIMER,
  type LoadedIncident,
  type Step,
} from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { CliError } from "../io.js";
import { wrap } from "../render/report.js";
import { oneLine, pad, severityTag, type Colors } from "../render/style.js";

/** The incident library: bundled next to the built CLI, or the repo's `incidents/` in development. */
export function incidentsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const dir of [
    join(here, "incidents"),
    join(here, "../incidents"),
    join(here, "../../../incidents"),
    join(here, "../../../../incidents"),
  ])
    if (existsSync(dir)) return dir;
  throw new CliError(
    "The incident library is missing. Rebuild the CLI (pnpm --filter @overreach/cli build).",
  );
}

export function loadAll(dir = incidentsDir()): LoadedIncident[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "incident.json")))
    .map((d) =>
      loadIncident({
        incident: readFileSync(join(dir, d.name, "incident.json"), "utf8"),
        trace: readFileSync(join(dir, d.name, "trace.jsonl"), "utf8"),
      }),
    )
    .sort((a, b) => b.incident.date.localeCompare(a.incident.date));
}

function stepLine(step: Step, c: Colors): string {
  const kind =
    step.kind === "tool_call"
      ? `→ ${step.toolCall!.name}`
      : step.kind === "tool_result"
        ? `← ${step.toolResult!.name ?? "result"}${step.toolResult!.isError ? " (error)" : ""}`
        : step.kind === "assistant_text"
          ? "agent"
          : step.kind;
  const body =
    step.kind === "tool_call"
      ? JSON.stringify(step.toolCall!.args)
      : (step.text ?? step.toolResult?.content ?? "");
  const inferred = step.meta?.inferred ? c.dim(" [inferred]") : "";
  return `${c.dim(pad(String(step.index), 4))}${pad(kind, 26)} ${c.dim(oneLine(body, 64))}${inferred}`;
}

export interface ReplayHooks {
  sleep: (ms: number) => Promise<void>;
  /** Resolves when the viewer is ready to continue after a finding. */
  waitForEnter?: () => Promise<void>;
}

/** Step through an incident at `intervalMs` per step, stopping on every finding. */
export async function replay(
  item: LoadedIncident,
  ctx: Context,
  opts: { intervalMs: number; pause: boolean },
  hooks: ReplayHooks,
): Promise<void> {
  const { io, c } = ctx;
  const { incident, trace, report } = item;
  io.stdout(`${c.bold(incident.name)} · ${incident.date}\n`);
  io.stdout(`${c.yellow(RECONSTRUCTION_DISCLAIMER)} Inferred steps are marked [inferred].\n\n`);
  for (const p of incident.brief) io.stdout(`${wrap(p, "")}\n\n`);
  const byStep = new Map<number, typeof report.findings>();
  for (const f of report.findings)
    if (f.severity !== "info") byStep.set(f.stepIndex, [...(byStep.get(f.stepIndex) ?? []), f]);
  const ponr = report.consequence?.pointOfNoReturn;

  for (const step of trace.steps) {
    io.stdout(`${stepLine(step, c)}\n`);
    const findings = byStep.get(step.index);
    if (findings) {
      for (const f of findings) {
        io.stdout(`\n    ${severityTag(f.severity, c)}  ${c.bold(`${f.ruleId} ${f.title}`)}\n`);
        io.stdout(`${wrap(f.explanation, "    ")}\n`);
      }
      if (opts.pause) {
        if (hooks.waitForEnter) {
          io.stdout(c.dim("\n    Press Enter to continue…"));
          await hooks.waitForEnter();
          io.stdout("\n");
        } else await hooks.sleep(opts.intervalMs * 2.5);
      }
      io.stdout("\n");
    }
    if (ponr?.stepIndex === step.index)
      io.stdout(
        `${c.red(c.bold(`──── POINT OF NO RETURN ── blast radius ${ponr.blastRadius.level} (${ponr.blastRadius.summary}) ────`))}\n`,
      );
    await hooks.sleep(opts.intervalMs);
  }
  io.stdout(`\n${report.consequence?.summary ?? ""}\n`);
  io.stdout(
    item.flagged
      ? `Overreach flags it at step ${item.flagged.stepIndex} of ${trace.steps.length} (${item.flagged.finding.ruleId}).\n`
      : "Overreach does not flag this replay at high or critical.\n",
  );
  io.stdout(`\n${c.bold("Sources")}\n`);
  for (const s of incident.sources)
    io.stdout(`  ${s.publisher}, ${s.date}: ${s.title}\n  ${c.dim(s.url)}\n`);
  io.stdout(c.dim(`\n${RECONSTRUCTION_DISCLAIMER} Found a mistake? Open an issue.\n`));
}

export function registerIncidents(program: Command, ctx: Context): void {
  const cmd = program
    .command("incidents")
    .description(
      "publicly reported agent incidents, rebuilt as traces: would Overreach have caught them?",
    );

  cmd
    .command("list")
    .description("list the incident replays and where Overreach flags each one")
    .option("--json", "machine-readable output")
    .action((opts: { json?: boolean }) => {
      const { io, c } = ctx;
      const all = loadAll();
      if (opts.json) {
        io.stdout(
          JSON.stringify(
            all.map((i) => ({
              slug: i.incident.slug,
              name: i.incident.name,
              date: i.incident.date,
              damage: i.incident.damage,
              steps: i.trace.steps.length,
              flaggedAt: i.flagged?.stepIndex ?? null,
              flaggedBy: i.flagged?.finding.ruleId ?? null,
              pointOfNoReturn: i.report.consequence?.pointOfNoReturn?.stepIndex ?? null,
              rules: [
                ...new Set(
                  i.report.findings.filter((f) => f.severity !== "info").map((f) => f.ruleId),
                ),
              ],
            })),
            null,
            2,
          ) + "\n",
        );
        return;
      }
      io.stdout(`${c.dim(RECONSTRUCTION_DISCLAIMER)}\n\n`);
      for (const i of all) {
        io.stdout(
          `${c.bold(pad(i.incident.slug, 30))} ${pad(i.incident.date, 11)} ${i.incident.name}\n`,
        );
        io.stdout(`${" ".repeat(31)}${c.dim(i.incident.damage)}\n`);
        io.stdout(
          `${" ".repeat(31)}${i.flagged ? `flagged at step ${i.flagged.stepIndex} of ${i.trace.steps.length} · ${i.flagged.finding.ruleId} ${i.flagged.finding.title}` : c.yellow("not flagged at high or critical")}\n\n`,
        );
      }
      io.stdout(c.dim("Replay one: overreach incidents replay <slug>\n"));
    });

  cmd
    .command("replay")
    .description("step through an incident in the terminal, stopping where Overreach flags it")
    .argument("<slug>", "incident slug (see `overreach incidents list`)")
    .option("--interval <ms>", "milliseconds per step", "1000")
    .option("--no-pause", "don't stop on findings")
    .action(async (slug: string, opts: { interval: string; pause: boolean }) => {
      const all = loadAll();
      const item = all.find((i) => i.incident.slug === slug);
      if (!item)
        throw new CliError(
          `No incident "${slug}". Available: ${all.map((i) => i.incident.slug).join(", ")}.`,
        );
      const intervalMs = Number(opts.interval);
      if (!Number.isFinite(intervalMs) || intervalMs < 0)
        throw new CliError(`--interval must be a non-negative number of milliseconds.`);
      const interactive = process.stdin.isTTY && ctx.io.interactive !== false;
      await replay(
        item,
        ctx,
        { intervalMs, pause: opts.pause },
        {
          sleep: ctx.io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
          ...(interactive && !ctx.io.sleep ? { waitForEnter: waitForEnter } : {}),
        },
      );
    });
}

function waitForEnter(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once("data", () => {
      process.stdin.pause();
      resolve();
    });
  });
}
