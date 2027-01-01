import { codingRules, RULES, type DryRunReport, type ReplayedDecision } from "@overreach/core";
import { oneLine, pad, type Colors } from "./style.js";

type Session = DryRunReport["sessions"][number];

const TITLES = new Map([...RULES, ...codingRules()].map((r) => [r.id, r.title]));
const num = (n: number) => n.toLocaleString("en-US");

/** `~/x` for paths under the home directory. */
function tilde(path: string, home: string): string {
  return home && path.startsWith(home + "/") ? `~${path.slice(home.length)}` : path;
}

/** A path ready to paste into a shell. */
function shellPath(path: string, home: string): string {
  const p = tilde(path, home);
  return /^[\w~./@+-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`;
}

function label(decision: ReplayedDecision["decision"], c: Colors): string {
  if (decision === "block") return c.bold(c.red("BLOCK"));
  if (decision === "confirm") return c.bold(c.yellow("ASK  "));
  return c.dim("allow");
}

const short = (d: ReplayedDecision["decision"]) => (d === "confirm" ? "ask" : d);

/** What the call was, in one line: the command, the file, the URL, or the arguments. */
function summary(tool: string, args: Record<string, unknown>): string {
  for (const key of ["command", "file_path", "notebook_path", "url", "path"])
    if (typeof args[key] === "string") return oneLine(args[key], 110);
  return oneLine(`${tool} ${JSON.stringify(args)}`, 110);
}

/** The reason without its "Blocked by Overreach (OR011): " head. */
function why(reason: string | undefined): string | undefined {
  return reason ? oneLine(reason.replace(/^[^:]*\(\w+(?:, \w+)*\):\s*/, ""), 140) : undefined;
}

function sessionTag(s: Session): string {
  return s.sessionId ? s.sessionId.slice(0, 6) : (s.path.split("/").pop() ?? s.path);
}

export function renderDryRun(
  report: DryRunReport,
  opts: { c: Colors; list: number; home: string; scope: string },
): string {
  const { c, home } = opts;
  const { totals, sessions } = report;
  const out: string[] = [];
  const claudeCode = sessions.some((s) => s.sessionId);
  const what = claudeCode
    ? `${num(totals.sessions)} Claude Code session${totals.sessions === 1 ? "" : "s"}`
    : `${num(totals.sessions)} trace${totals.sessions === 1 ? "" : "s"}`;
  out.push(
    `${c.bold("Overreach guard dry-run")} · ${what}${opts.scope ? ` ${opts.scope.replace(/^for (.*)$/, (_, p: string) => `for ${tilde(p, home)}`)}` : ""}`,
  );

  const configs = new Map<string, number>();
  for (const s of sessions) configs.set(s.config, (configs.get(s.config) ?? 0) + 1);
  const configText =
    configs.size === 1
      ? tilde([...configs.keys()][0]!, home)
      : [...configs]
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${tilde(k, home)} (${n})`)
          .join(", ");
  out.push(
    c.dim(
      `Config: ${configText}${report.against ? ` · against ${tilde(report.against, home)}` : ""}`,
    ),
  );
  for (const w of new Set(sessions.flatMap((s) => s.warnings))) out.push(c.yellow(`! ${w}`));
  out.push("");

  const per1000 = (n: number) =>
    totals.consequential > 0
      ? `${((n * 1000) / totals.consequential).toFixed(1)} per 1,000 consequential calls`
      : "";
  const row = (name: string, n: number, note = "") =>
    `  ${pad(name, 24)}${num(n).padStart(7)}   ${c.dim(note)}`.trimEnd();
  out.push(row("Tool calls checked", totals.checked));
  out.push(row("Consequential", totals.consequential, "(not classified as a read)"));
  out.push(row("Would ask", totals.counts.confirm, per1000(totals.counts.confirm)));
  out.push(row("Would block", totals.counts.block, per1000(totals.counts.block)));

  const rules = Object.entries(totals.byRule).sort(
    (a, b) => b[1].block + b[1].confirm - (a[1].block + a[1].confirm) || a[0].localeCompare(b[0]),
  );
  if (rules.length > 0) {
    out.push("", "  By rule");
    for (const [id, n] of rules) {
      const parts = [n.block ? `${n.block} block` : "", n.confirm ? `${n.confirm} ask` : ""].filter(
        Boolean,
      );
      out.push(`    ${pad(id, 7)}${pad(TITLES.get(id) ?? "", 42)} ${parts.join(", ")}`);
    }
  }

  // The safety net: snapshots before destructive local commands.
  if (totals.snapshots) {
    const sn = totals.snapshots;
    out.push(
      "",
      "  Safety net (snapshot, then allow)",
      row("  Asks allowed instead", sn.asks, "(local git: reset, checkout, clean)"),
      row("  Snapshotted silently", sn.silent, "(allowed anyway: rm inside the project, …)"),
      row("  Force-pushes recorded", sn.recorded, "(still asked)"),
    );
  }

  // Verify before done (Claude Code's Stop hook).
  const verifyOn = sessions.filter((s) => s.verify && s.verify.mode !== "off");
  const sentBack = verifyOn.flatMap((s) => s.verify!.flagged.map((f) => ({ s, f })));
  if (totals.verify) {
    const modes = new Set(verifyOn.map((s) => s.verify!.mode));
    const verb =
      modes.size === 1 && modes.has("warn") ? "Would warn you" : "Would send Claude back";
    out.push(
      "",
      '  Verify before done ("tests pass" claims)',
      verifyOn.length === 0
        ? c.dim("    verify.mode is off")
        : row(
            `  ${verb}`,
            sentBack.length,
            `(at ${num(totals.verify.turnEnds)} turn ends${totals.verify.turnEnds > 0 ? `, ${((sentBack.length * 100) / totals.verify.turnEnds).toFixed(1)} per 100` : ""})`,
          ),
    );
  }

  const listed = (items: string[][], heading: string | undefined, total: number) => {
    if (total === 0 || opts.list === 0) return;
    if (heading) out.push("", `  ${heading}`);
    for (const lines of items.slice(0, opts.list)) out.push(...lines.map((l) => `    ${l}`));
    if (total > opts.list)
      out.push(c.dim(`    … and ${num(total - opts.list)} more (--list all, or --json)`));
  };

  if (report.against && totals.against) {
    out.push(
      "",
      row(`With ${report.against.split("/").pop()}:`, 0).replace(/\s+0$/, ""),
      row("  Would ask", totals.against.counts.confirm, per1000(totals.against.counts.confirm)),
      row("  Would block", totals.against.counts.block, per1000(totals.against.counts.block)),
    );
    const changes = sessions.flatMap((s) => (s.changes ?? []).map((ch) => ({ s, ch })));
    if (totals.contracts)
      out.push(
        c.dim(
          `    ${num(totals.contracts.drafted)} of ${num(totals.contracts.requests)} requests drafted a contract, each taken as approved until the next`,
        ),
      );
    out.push("", `  Decisions that change: ${num(changes.length)} of ${num(totals.checked)}`);
    const items = changes.map(({ s, ch }) => [
      `${short(ch.before.decision)} → ${short(ch.after.decision)}  ${pad(
        [...new Set([...ch.before.rules, ...ch.after.rules])].join(", ") || "-",
        6,
      )} ${c.dim(`${sessionTag(s)} · step ${ch.stepIndex} · ${ch.tool}`)}  ${summary(ch.tool, ch.args)}`,
    ]);
    listed(items, undefined, changes.length);
  } else {
    const flagged = sessions
      .flatMap((s) => s.flagged.map((d) => ({ s, d })))
      .sort(
        (a, b) =>
          Number(b.d.decision === "block") - Number(a.d.decision === "block") ||
          sessions.indexOf(a.s) - sessions.indexOf(b.s) ||
          a.d.stepIndex - b.d.stepIndex,
      );
    const items = flagged.map(({ s, d }) => {
      const reason = why(d.reason);
      return [
        `${label(d.decision, c)}  ${pad(d.rules.join(", ") || "-", 6)} ${c.dim(`${sessionTag(s)} · step ${d.stepIndex} · ${d.tool}${d.failSafe ? " · fail-safe" : ""}`)}`,
        `       ${summary(d.tool, d.args)}`,
        ...(reason ? [c.dim(`       ${reason}`)] : []),
        c.dim(`       → overreach explain-step ${shellPath(s.path, home)} ${d.stepIndex}`),
      ];
    });
    listed(items, "Calls that wouldn't have gone straight through", flagged.length);
  }

  if (sentBack.length > 0)
    listed(
      sentBack.map(({ s, f }) => [
        `${pad(f.claims.map((cl) => cl.family).join(", "), 6)} ${c.dim(`${sessionTag(s)} · step ${f.stepIndex}`)}`,
        ...f.claims.map(
          (cl) =>
            `       ${cl.problem.replace(/^You said/, "Claude said").replace(/\byour last edit\b/, "its last edit")}`,
        ),
      ]),
      "Claims that wouldn't have passed",
      sentBack.length,
    );

  out.push(
    "",
    c.dim("No tool was run. Each decision is computed against the run as it actually happened."),
  );
  return out.join("\n") + "\n";
}
