import { classifyShellCommand, shellParts, SHELL_TOOL } from "../classify/shell.js";
import { CLASS_RANK, isHarnessTool } from "../classify/index.js";
import { secretsIn } from "../preflight/index.js";
import type { DryRunReport, ReplayedDecision } from "./replay.js";

/** Programs named in a shared summary: public tools, never a project's own scripts. */
const PROGRAMS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "ln",
  "chmod",
  "chown",
  "find",
  "sed",
  "dd",
  "truncate",
  "shred",
  "mkfs",
  "kill",
  "pkill",
  "git",
  "gh",
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "bun",
  "bunx",
  "pip",
  "uv",
  "cargo",
  "go",
  "make",
  "terraform",
  "tofu",
  "kubectl",
  "helm",
  "docker",
  "podman",
  "aws",
  "gcloud",
  "az",
  "heroku",
  "vercel",
  "railway",
  "fly",
  "flyctl",
  "supabase",
  "firebase",
  "prisma",
  "drizzle-kit",
  "psql",
  "mysql",
  "sqlite3",
  "mongosh",
  "redis-cli",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "python",
  "python3",
  "node",
  "deno",
  "bash",
  "sh",
  "zsh",
  "sudo",
  "crontab",
  "launchctl",
  "systemctl",
  "brew",
  "apt",
  "apt-get",
]);
/** Those whose first word after the program says what it does (git push, terraform destroy). */
const SUBCOMMANDS = new Set([
  "git",
  "gh",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "pip",
  "uv",
  "cargo",
  "go",
  "terraform",
  "tofu",
  "kubectl",
  "helm",
  "docker",
  "podman",
  "aws",
  "gcloud",
  "az",
  "heroku",
  "vercel",
  "railway",
  "fly",
  "flyctl",
  "supabase",
  "firebase",
  "prisma",
  "drizzle-kit",
  "brew",
  "apt",
  "apt-get",
  "systemctl",
  "launchctl",
]);

/** `git push`, `rm`, or "a command": a shell call's shape without its arguments. */
function commandShape(command: string): string {
  const parts = shellParts(command);
  // The segment that does the most: `git push --force` in `git add . && git commit && git push --force`.
  let part = parts[0];
  for (const p of parts)
    if (
      CLASS_RANK[classifyShellCommand(p.words.join(" "))] >
      CLASS_RANK[classifyShellCommand(part!.words.join(" "))]
    )
      part = p;
  const words = (part?.words ?? []).filter((w) => !w.includes("=") && w !== "sudo");
  const program = (words[0] ?? "").split("/").pop() ?? "";
  if (!PROGRAMS.has(program)) return "a command";
  const sub = words.slice(1).find((w) => !w.startsWith("-"));
  return SUBCOMMANDS.has(program) && sub && /^[a-z][a-z:-]{1,19}$/.test(sub)
    ? `${program} ${sub}`
    : program;
}

/** What a flagged call was, with nothing of the user's in it. */
export function callShape(d: Pick<ReplayedDecision, "tool" | "args" | "actionClass">): string {
  if (SHELL_TOOL.test(d.tool) && typeof d.args.command === "string")
    return `${/^[A-Za-z_]+$/.test(d.tool) && d.tool.length <= 20 ? d.tool : "shell"}: ${commandShape(d.args.command)}`;
  if (isHarnessTool(d.tool)) return d.tool;
  if (d.tool.startsWith("mcp__")) return `an MCP tool (${d.actionClass})`;
  return `a custom tool (${d.actionClass})`;
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

/**
 * `overreach guard dry-run --share`: the dry run as counts and call shapes, to paste to the
 * Overreach maintainers. No paths, project names, session ids, arguments, file contents or
 * messages: tool names only when public (a harness's own, a shell), commands only as the program
 * and its subcommand, when the program is a public one.
 */
export function shareDryRun(report: DryRunReport, opts: { date?: string } = {}): string {
  const t = report.totals;
  const flagged = t.counts.confirm + t.counts.block;
  const lines: string[] = [
    "overreach dry-run share v1",
    `overreach ${report.overreachVersion} · ${(opts.date ?? report.generatedAt).slice(0, 10)}`,
    `sessions ${t.sessions} · calls checked ${t.checked} · consequential ${t.consequential}`,
    `allow ${t.counts.allow} · confirm ${t.counts.confirm} · block ${t.counts.block} · stopped ${pct(flagged, t.consequential)} of consequential calls`,
    `configs: ${report.sessions.filter((s) => s.config === "defaults").length} sessions on defaults, ${report.sessions.filter((s) => s.config !== "defaults").length} on a project config; ${report.sessions.reduce((n, s) => n + s.warnings.length, 0)} config warnings`,
  ];
  const rules = Object.entries(t.byRule).sort(([a], [b]) => a.localeCompare(b));
  if (rules.length) {
    lines.push("", "by rule (confirm / block):");
    for (const [rule, r] of rules) lines.push(`  ${rule} ${r.confirm} / ${r.block}`);
  }
  const shapes = new Map<string, number>();
  for (const s of report.sessions)
    for (const d of s.flagged) {
      const key = `${d.decision} · ${callShape(d)} · ${d.rules.join(", ") || "no rule"}${d.failSafe ? " · fail-safe" : ""}`;
      shapes.set(key, (shapes.get(key) ?? 0) + 1);
    }
  if (shapes.size) {
    lines.push("", "flagged calls (count · decision · what · rules):");
    for (const [key, n] of [...shapes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
      lines.push(`  ${n} · ${key}`);
  }
  if (t.verify) {
    const families = new Map<string, number>();
    for (const s of report.sessions)
      for (const f of s.verify?.flagged ?? [])
        for (const c of f.claims)
          families.set(
            `${c.family} ${c.verdict}`,
            (families.get(`${c.family} ${c.verdict}`) ?? 0) + 1,
          );
    lines.push(
      "",
      `verify before done: ${t.verify.flagged} of ${t.verify.turnEnds} turn ends flagged${families.size ? ` (${[...families].map(([k, n]) => `${k} ${n}`).join(", ")})` : ""}`,
    );
  }
  if (t.snapshots)
    lines.push(
      `snapshots: ${t.snapshots.asks} asks avoided, ${t.snapshots.silent} silent, ${t.snapshots.recorded} force-pushes recorded`,
    );
  if (t.against)
    lines.push(
      `${t.contracts ? `with task contracts (${t.contracts.drafted} of ${t.contracts.requests} requests drafted one)` : "with the second config"}: allow ${t.against.counts.allow} · confirm ${t.against.counts.confirm} · block ${t.against.counts.block} · ${t.against.changes} calls change`,
    );
  const text = `${lines.join("\n")}\n`;
  // Nothing above comes from the user's text, but check: a secret here is a bug, not a risk to take.
  if (secretsIn(text).length) throw new Error("The share summary would contain a secret.");
  return text;
}
