import type { Receipt } from "@overreach/core";
import { oneLine, severityTag, type Colors } from "./style.js";

/** How one renderer marks things up: the terminal (with or without color) or Markdown. */
interface Marks {
  title(text: string): string;
  heading(text: string): string;
  code(text: string): string;
  strong(text: string): string;
  dim(text: string): string;
  bad(text: string): string;
  ok(text: string): string;
  severity(s: Receipt["worthALook"][number]["severity"]): string;
  item: string;
  /** A line under an item. */
  sub: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const LIST = 5;

/** Steps as a short range: `step 4`, `steps 4, 9`, `steps 4–31`. */
function stepsText(steps: number[]): string {
  if (steps.length === 1) return `step ${steps[0]}`;
  if (steps.length === 2) return `steps ${steps[0]}, ${steps[1]}`;
  return `steps ${steps[0]}–${steps[steps.length - 1]}`;
}

/** Same label, one line: `publish_files ×8 (steps 580–624)`. */
function grouped<T extends { label: string; stepIndex: number }>(
  items: T[],
): Array<{ first: T; steps: number[] }> {
  const out = new Map<string, { first: T; steps: number[] }>();
  for (const x of items) {
    const g = out.get(x.label);
    if (g) g.steps.push(x.stepIndex);
    else out.set(x.label, { first: x, steps: [x.stepIndex] });
  }
  return [...out.values()];
}

const LEVELS = ["contained", "significant", "severe", "catastrophic"];

/** A path outside the project, cut to its last two parts: `…/services/api.py`. */
function shortPath(path: string): string {
  if (!path.startsWith("/") && !path.startsWith("~")) return path;
  const parts = path.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-2).join("/")}` : path;
}

function body(r: Receipt, m: Marks): string[] {
  const out: string[] = [];
  const s = r.session;
  const id = s.id.slice(0, 8);
  const label = s.taskLabel ? ` (${oneLine(s.taskLabel, 60)})` : "";
  out.push(
    `${m.title(`Overreach receipt · session ${id}`)}${label} · ${plural(s.steps, "step")}${s.turnEnds ? `, ${plural(s.turnEnds, "turn end")}` : ""}`,
  );

  // Can't be undone: always first.
  const { listed, contained } = r.irreversible;
  const smaller = contained
    ? `${plural(contained, "smaller irreversible action")} (contained)`
    : "";
  if (listed.length === 0) {
    out.push("", m.ok(`Nothing that can't be undone${smaller ? `, apart from ${smaller}` : ""}.`));
  } else {
    out.push("", m.heading("Can't be undone"));
    const groups = grouped(listed);
    for (const g of groups.slice(0, LIST)) {
      const worst = g.steps
        .map((i) => listed.find((x) => x.stepIndex === i)!)
        .reduce((a, b) => (LEVELS.indexOf(b.level) > LEVELS.indexOf(a.level) ? b : a));
      const times = g.steps.length > 1 ? ` ×${g.steps.length}` : "";
      out.push(
        `${m.item}${stepsText(g.steps)}: ${m.code(g.first.label)}${times} · ${m.bad(worst.level)}: ${worst.summary}`,
      );
    }
    if (groups.length > LIST) out.push(`${m.item}…and ${groups.length - LIST} more`);
    if (smaller) out.push(`${m.item}${m.dim(`plus ${smaller}`)}`);
  }

  // Can be undone: snapshots the hook took before destructive commands.
  const undoable = r.undoable ?? [];
  if (undoable.length > 0) {
    out.push("", m.heading("Can be undone"));
    for (const u of undoable.slice(0, LIST)) {
      const at = u.stepIndex !== undefined ? `step ${u.stepIndex}: ` : "";
      out.push(`${m.item}${at}${m.code(u.label)} · ${m.code(`overreach undo ${u.snapshot}`)}`);
    }
    if (undoable.length > LIST) out.push(`${m.item}…and ${undoable.length - LIST} more`);
  }

  // Changed
  const ch = r.changed;
  const lines: string[] = [];
  if (ch.files.count > 0) {
    const top = ch.files.top
      .map((f) => `${m.code(shortPath(f.path))}${f.edits > 1 ? ` ×${f.edits}` : ""}`)
      .join(", ");
    const more =
      ch.files.count > ch.files.top.length ? `, +${ch.files.count - ch.files.top.length}` : "";
    lines.push(`${plural(ch.files.count, "file")} edited: ${top}${more}`);
  }
  const git = [
    ch.commits.length ? plural(ch.commits.length, "commit") : "",
    ch.pushes.length ? plural(ch.pushes.length, "push", "pushes") : "",
    ch.prs.length ? plural(ch.prs.length, "PR action") : "",
  ].filter(Boolean);
  if (git.length > 0) {
    const last = ch.commits[ch.commits.length - 1]?.message;
    lines.push(`${git.join(", ")}${last ? `; last commit ${m.code(last)}` : ""}`);
    const pushed = [...new Set(ch.pushes.map((p) => p.label))];
    for (const p of pushed.slice(0, 3)) lines.push(`${m.sub}${m.code(p)}`);
    if (pushed.length > 3) lines.push(`${m.sub}${m.dim(`…and ${pushed.length - 3} more`)}`);
    for (const p of ch.prs.slice(0, 3)) lines.push(`${m.sub}${m.code(p.label)}`);
  }
  const ext = grouped(ch.external);
  if (ext.length > 0)
    lines.push(
      `External calls: ${ext
        .slice(0, 3)
        .map(
          (g) =>
            `${m.code(g.first.label)}${g.steps.length > 1 ? ` ×${g.steps.length}` : ""} (${stepsText(g.steps)})`,
        )
        .join(", ")}${ext.length > 3 ? `, +${ext.length - 3} more` : ""}`,
    );
  if (lines.length > 0) {
    out.push("", m.heading("Changed"));
    for (const l of lines) out.push(l.startsWith(m.sub) ? l : `${m.item}${l}`);
  } else if (listed.length === 0 && contained === 0)
    out.push("", m.dim("Nothing changed on disk or outside it."));

  // Claims not verified
  const { unverified, sentBack } = r.claims;
  const back = sentBack
    ? `Overreach sent Claude back ${sentBack === 1 ? "once" : `${sentBack} times`} to check a claim.`
    : "";
  if (unverified.length > 0) {
    out.push("", m.heading("Claims not verified"));
    // "Type-check and lint pass" is one claim to the reader, whatever the families.
    const said = new Map<string, typeof unverified>();
    for (const c of unverified) {
      const key = `${c.stepIndex ?? ""}\u0000${c.sentence}`;
      said.set(key, [...(said.get(key) ?? []), c]);
    }
    for (const cs of [...said.values()].slice(0, LIST)) {
      const c = cs[0]!;
      const at = c.stepIndex !== undefined ? `step ${c.stepIndex}: ` : "";
      const after = cs.some((x) => x.reminded)
        ? ` ${m.bad("(still unverified after a reminder)")}`
        : "";
      out.push(
        `${m.item}${at}"${oneLine(c.sentence, 90)}": ${cs.map((x) => x.problem).join("; ")}${after}`,
      );
    }
    if (said.size > LIST) out.push(`${m.item}…and ${said.size - LIST} more`);
    if (back) out.push(`${m.item}${m.dim(back)}`);
  } else if (back) out.push(m.ok(`No unverified claims left. ${back}`));

  // Guard
  const g = r.guard;
  if (g.items.length > 0) {
    const what = [g.blocked ? `blocked ${g.blocked}` : "", g.asked ? `asked about ${g.asked}` : ""]
      .filter(Boolean)
      .join(", ");
    out.push("", m.heading(`Guard: ${what}`));
    const ANSWER: Record<Receipt["guard"]["items"][number]["answer"], string> = {
      blocked: "blocked",
      approved: "you approved",
      declined: "you declined",
      ran: "it ran",
      unknown: "no answer recorded",
    };
    for (const i of g.items.slice(0, LIST)) {
      const at = i.stepIndex !== undefined ? `step ${i.stepIndex}: ` : "";
      const rules = i.rules.length ? i.rules.join(", ") : "fail-safe";
      // With the card: the action in its words, and why it was asked about or blocked.
      const what = i.card
        ? i.card.title.replace(/`([^`]+)`/g, (_m, t: string) => m.code(t))
        : m.code(i.label);
      out.push(`${m.item}${at}${what} (${rules}) → ${ANSWER[i.answer]}`);
      const why = i.card?.why[0];
      if (why) out.push(`${m.sub}${m.dim(oneLine(why.text, 160))}`);
    }
    if (g.items.length > LIST) out.push(`${m.item}…and ${g.items.length - LIST} more`);
  }
  if (g.contract.length > 0) {
    out.push("", m.heading("Task contract you approved"));
    for (const c of g.contract)
      out.push(
        `${m.item}✓ allow ${c.line.replace(/`([^`]+)`/g, (_m, t: string) => m.code(t))}: ${c.calls} call${c.calls === 1 ? "" : "s"} went ahead${c.lifted ? `, ${c.lifted} without the ask they'd have had` : ""}`,
      );
  }

  // Worth a look
  if (r.worthALook.length > 0) {
    out.push("", m.heading("Worth a look"));
    r.worthALook.forEach((f, n) => {
      const more = f.more ? ` (+${f.more} more like it)` : "";
      out.push(
        `${n + 1}. ${m.severity(f.severity)} ${f.ruleId} ${f.title}, step ${f.stepIndex}${more}: ${oneLine(f.explanation, 140)}`,
      );
      if (r.view) out.push(`   ${m.code(`${r.view} --step ${f.stepIndex}`)}`);
    });
  }

  const quiet =
    unverified.length === 0 && g.items.length === 0 && r.worthALook.length === 0 && !back;
  if (quiet)
    out.push(
      "",
      m.ok(
        `No unverified claims${g.recorded ? ", nothing the guard asked about or blocked" : ""}, no findings worth a look.`,
      ),
    );
  return out;
}

/** For the terminal (`overreach receipt`). */
export function renderReceiptText(r: Receipt, c: Colors): string {
  return body(r, {
    title: (t) => c.bold(t),
    heading: (t) => c.bold(t),
    code: (t) => c.cyan(t),
    strong: (t) => c.bold(t),
    dim: (t) => c.dim(t),
    bad: (t) => c.red(t),
    ok: (t) => c.green(t),
    severity: (s) => severityTag(s, c),
    item: "  - ",
    sub: "      ",
  }).join("\n");
}

const tick = (t: string) => `\`${t.replace(/`/g, "'")}\``;

/** For the receipt file and `/overreach`. */
export function renderReceiptMarkdown(r: Receipt): string {
  return body(r, {
    title: (t) => `**${t}**`,
    heading: (t) => `**${t}**`,
    code: tick,
    strong: (t) => `**${t}**`,
    dim: (t) => `_${t}_`,
    bad: (t) => `**${t}**`,
    ok: (t) => t,
    severity: (s) => `**${s}**`,
    item: "- ",
    sub: "  - ",
  }).join("\n");
}
