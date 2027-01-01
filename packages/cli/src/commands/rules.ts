import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  compilePolicy,
  describePolicy,
  RULES,
  ruleSupports,
  type PolicyIssue,
  type PolicyLine,
} from "@overreach/core";
import { readPolicyFiles, userPolicyPath } from "@overreach/guard";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { pad, severityTag } from "../render/style.js";

interface Opts {
  json?: boolean;
  explain?: boolean;
  fromClaudeMd?: boolean;
}

export function registerRules(program: Command, ctx: Context): void {
  program
    .command("rules")
    .description("list detection rules, or explain OVERREACH.md with --explain")
    .option("--json", "machine-readable output")
    .option("--explain", "show how each line of OVERREACH.md was understood, or why it wasn't")
    .option(
      "--from-claude-md",
      "with --explain: list CLAUDE.md lines that would compile as OVERREACH.md rules",
    )
    .action((opts: Opts) => {
      if (opts.explain || opts.fromClaudeMd) {
        if (opts.fromClaudeMd) fromClaudeMd(ctx, opts);
        else explain(ctx, opts);
        return;
      }
      const rows = RULES.map((r) => ({
        id: r.id,
        title: r.title,
        defaultSeverity: r.defaultSeverity,
        modes: ruleSupports(r, "guard") ? ["analyze", "guard"] : ["analyze"],
        description: r.description,
      }));
      if (opts.json) {
        ctx.io.stdout(JSON.stringify(rows, null, 2) + "\n");
        return;
      }
      for (const r of rows) {
        ctx.io.stdout(
          `${ctx.c.bold(r.id)}  ${pad(r.title, 38)} ${pad(severityTag(r.defaultSeverity, ctx.c), 12)} ${pad(r.modes.length > 1 ? "analyze+guard" : "analyze-only", 14)} ${ctx.c.dim(r.description)}\n`,
        );
      }
    });
}

type Entry =
  | { line: number; kind: "rule"; text: string; rules: PolicyLine[] }
  | { line: number; kind: "unparsed" | "prose"; text: string; reason: string };

function entries(file: string, rules: PolicyLine[], unparsed: PolicyIssue[], prose: PolicyIssue[]) {
  const byLine = new Map<number, Entry>();
  for (const r of rules.filter((r) => r.file === file)) {
    const e = byLine.get(r.line);
    if (e?.kind === "rule") e.rules.push(r);
    else byLine.set(r.line, { line: r.line, kind: "rule", text: r.text, rules: [r] });
  }
  // A line with a rule and a part not understood shows both: the rule, then why the rest isn't.
  const out = [...byLine.values()];
  for (const u of unparsed.filter((u) => u.file === file))
    out.push({ line: u.line, kind: "unparsed", text: u.text, reason: u.reason });
  for (const p of prose.filter((p) => p.file === file))
    out.push({ line: p.line, kind: "prose", text: p.text, reason: p.reason });
  return out.sort((a, b) => a.line - b.line || (a.kind === "rule" ? -1 : 1));
}

function explain(ctx: Context, opts: Opts): void {
  const { io, c } = ctx;
  const env = io.env ?? process.env;
  const policy = readPolicyFiles({ projectDir: io.cwd, env });
  // Every line as compiled, including user lines a project line replaced.
  const all = policy.files.flatMap((f) => {
    const r = compilePolicy(readFileSync(f.path, "utf8"), { file: f.display, source: f.source });
    return r.rules;
  });
  const replaced = all.filter((l) => !policy.lines.some((p) => same(p, l)));
  if (opts.json) {
    io.stdout(
      JSON.stringify(
        {
          files: policy.files.map((f) => ({
            path: f.path,
            display: f.display,
            source: f.source,
            lines: entries(f.display, all, policy.unparsed, policy.prose).map((e) =>
              e.kind === "rule"
                ? {
                    line: e.line,
                    text: e.text,
                    rules: e.rules,
                    understood: e.rules.map(describePolicy),
                  }
                : e,
            ),
          })),
          enforced: policy.lines.length,
          notUnderstood: policy.unparsed.length,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (policy.files.length === 0) {
    io.stdout(
      `No OVERREACH.md in ${io.cwd} or at ${userPolicyPath(env)}.\n` +
        c.dim(
          "Write one rule per line, for example:\n  Never run migrations against production.\n  Never open `clients/acme/**`.\n  Ask before pushing to `main`.\n",
        ),
    );
    return;
  }
  for (const f of policy.files) {
    io.stdout(`${c.bold(f.display)} ${c.dim(`(${f.source}: ${f.path})`)}\n`);
    const list = entries(f.display, all, policy.unparsed, policy.prose);
    if (list.length === 0) io.stdout(c.dim("  (empty)\n"));
    for (const e of list) {
      const at = c.dim(pad(`L${e.line}`, 5));
      if (e.kind === "rule") {
        for (const r of e.rules) {
          const lost = replaced.includes(r) ? c.dim(" (replaced by a project line)") : "";
          const tag = r.effect === "block" ? c.red("→") : c.yellow("→");
          io.stdout(`  ${at} ${tag} ${describePolicy(r)}${lost}\n`);
        }
      } else if (e.kind === "unparsed") {
        io.stdout(`  ${at} ${c.red("✗")} not understood, not enforced: ${e.reason}\n`);
      } else {
        io.stdout(
          `  ${at} ${c.dim(`· ${e.reason}: ${e.text.length > 60 ? `${e.text.slice(0, 59)}…` : e.text}`)}\n`,
        );
      }
    }
  }
  const n = policy.lines.length;
  const u = policy.unparsed.length;
  io.stdout(
    `\n${n} ${n === 1 ? "rule" : "rules"} enforced${u > 0 ? c.red(`, ${u} ${u === 1 ? "line" : "lines"} not understood`) : ""}.\n`,
  );
}

function same(a: PolicyLine, b: PolicyLine): boolean {
  return (
    a.file === b.file && a.line === b.line && JSON.stringify(a.match) === JSON.stringify(b.match)
  );
}

/** CLAUDE.md files Claude Code loads for this project: project, local, `.claude/rules`, user. */
export function claudeMdFiles(
  cwd: string,
  home: string,
  claudeDir: string,
): Array<{ path: string; display: string }> {
  const out: Array<{ path: string; display: string }> = [];
  const add = (path: string, display: string) => {
    if (existsSync(path)) out.push({ path, display });
  };
  add(join(cwd, "CLAUDE.md"), "CLAUDE.md");
  add(join(cwd, ".claude", "CLAUDE.md"), ".claude/CLAUDE.md");
  add(join(cwd, "CLAUDE.local.md"), "CLAUDE.local.md");
  for (const [dir, label] of [
    [join(cwd, ".claude", "rules"), ".claude/rules"],
    [join(claudeDir, "rules"), "~/.claude/rules"],
  ] as const) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort())
      add(join(dir, f), `${label}/${f}`);
  }
  add(
    join(claudeDir, "CLAUDE.md"),
    claudeDir === join(home, ".claude") ? "~/.claude/CLAUDE.md" : join(claudeDir, "CLAUDE.md"),
  );
  return out;
}

function fromClaudeMd(ctx: Context, opts: Opts): void {
  const { io, c } = ctx;
  const env = io.env ?? process.env;
  const home = env.HOME ?? homedir();
  const files = claudeMdFiles(io.cwd, home, env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"));
  const found = files.map((f) => {
    const r = compilePolicy(readFileSync(f.path, "utf8"), { file: f.display });
    return { ...f, rules: r.rules, unparsed: r.unparsed };
  });
  if (opts.json) {
    io.stdout(
      JSON.stringify(
        found.map((f) => ({
          path: f.path,
          display: f.display,
          wouldCompile: f.rules.map((r) => ({
            line: r.line,
            text: r.text,
            understood: describePolicy(r),
            rule: r,
          })),
          notUnderstood: f.unparsed.length,
        })),
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (found.length === 0) {
    io.stdout(`No CLAUDE.md for ${io.cwd}.\n`);
    return;
  }
  let total = 0;
  for (const f of found) {
    io.stdout(`${c.bold(f.display)} ${c.dim(`(${f.path})`)}\n`);
    if (f.rules.length === 0) io.stdout(c.dim("  no lines that would compile\n"));
    for (const r of f.rules) {
      total++;
      io.stdout(
        `  ${c.dim(pad(`L${r.line}`, 5))} ${r.text}\n        ${c.dim("→")} ${describePolicy(r)}\n`,
      );
    }
    if (f.unparsed.length > 0)
      io.stdout(
        c.dim(
          `  ${f.unparsed.length} more ${f.unparsed.length === 1 ? "line reads" : "lines read"} like a rule but wouldn't compile.\n`,
        ),
      );
  }
  io.stdout(
    `\n${c.dim("CLAUDE.md is context for Claude, not enforced. ")}${
      total > 0
        ? `Move ${total === 1 ? "this line" : `these ${total} lines`} to OVERREACH.md to enforce ${total === 1 ? "it" : "them"}.`
        : "Nothing here would compile; see `overreach rules --explain` for the forms that do."
    }\n`,
  );
}
