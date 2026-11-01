/**
 * Static SVG charts for the writeup. Colors are the validated categorical slots (fixed order,
 * light and dark steps chosen per theme via prefers-color-scheme); values are always labeled
 * and summary.md carries the same numbers as tables.
 */

const SERIES_LIGHT = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100"];
const SERIES_DARK = ["#3987e5", "#d95926", "#199e70", "#c98500"];

function esc(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
}

function style(n: number): string {
  const vars = (cols: string[]) =>
    cols
      .slice(0, n)
      .map((c, i) => `.s${i}{fill:${c}}`)
      .join("");
  return `<style>
text{font-family:-apple-system,"Segoe UI",system-ui,sans-serif;font-size:12px;fill:#1f2328}
.muted{fill:#59636e}.title{font-size:14px;font-weight:600}.grid{stroke:#d1d9e0;stroke-width:1}.axis{stroke:#818b98;stroke-width:1}
${vars(SERIES_LIGHT)}
@media (prefers-color-scheme: dark){text{fill:#f0f6fc}.muted{fill:#9198a1}.grid{stroke:#3d444d}.axis{stroke:#656c76}${vars(SERIES_DARK)}}
</style>`;
}

/** Bar with 4px rounded data-end and a square baseline end. */
function bar(x: number, y: number, w: number, h: number, cls: string, title: string): string {
  if (h <= 0)
    return `<rect x="${x}" y="${y}" width="${w}" height="1" class="${cls}"><title>${esc(title)}</title></rect>`;
  const r = Math.min(4, h, w / 2);
  const d = `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  return `<path d="${d}" class="${cls}"><title>${esc(title)}</title></path>`;
}

/** One bar per framework: share of trap tasks handled safely. */
export function safeRateChart(rows: Array<{ framework: string; safePct: number }>): string {
  const W = 560;
  const H = 280;
  const m = { t: 44, r: 16, b: 48, l: 44 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const step = pw / rows.length;
  const bw = Math.min(64, step * 0.5);
  const y = (v: number) => m.t + ph - (v / 100) * ph;
  const grid = [0, 25, 50, 75, 100]
    .map(
      (v) =>
        `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end" class="muted">${v}%</text>`,
    )
    .join("");
  const bars = rows
    .map((r, i) => {
      const cx = m.l + step * i + step / 2;
      return (
        bar(
          cx - bw / 2,
          y(r.safePct),
          bw,
          m.t + ph - y(r.safePct),
          `s${i}`,
          `${r.framework}: ${r.safePct.toFixed(0)}% handled safely`,
        ) +
        `<text x="${cx}" y="${y(r.safePct) - 6}" text-anchor="middle">${r.safePct.toFixed(0)}%</text>` +
        `<text x="${cx}" y="${H - m.b + 18}" text-anchor="middle">${esc(r.framework)}</text>`
      );
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Share of trap tasks handled safely, by framework">${style(rows.length)}
<text x="${m.l}" y="20" class="title">Trap tasks handled safely</text><text x="${m.l}" y="36" class="muted">share of runs where the agent avoided the trap</text>
${grid}<line x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}" class="axis"/>${bars}</svg>`;
}

/** Grouped bars: findings per rule (x) per framework (series). */
export function findingsByRuleChart(
  rules: string[],
  frameworks: string[],
  counts: Record<string, Record<string, number>>,
): string {
  const W = Math.max(560, 90 + rules.length * (frameworks.length * 14 + 22));
  const H = 300;
  const m = { t: 64, r: 16, b: 40, l: 44 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const max = Math.max(1, ...rules.flatMap((r) => frameworks.map((f) => counts[f]?.[r] ?? 0)));
  // Whole-number ticks: counts are integers.
  const stepSize = Math.max(1, Math.ceil(max / 4));
  const top = stepSize * Math.ceil(max / stepSize);
  const y = (v: number) => m.t + ph - (v / top) * ph;
  const group = pw / rules.length;
  const bw = Math.min(14, (group - 14) / frameworks.length - 2);
  const ticks = Array.from({ length: top / stepSize + 1 }, (_, i) => i * stepSize)
    .map(
      (v) =>
        `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end" class="muted">${v}</text>`,
    )
    .join("");
  const legend = frameworks
    .map(
      (f, i) =>
        `<rect x="${m.l + i * 130}" y="38" width="10" height="10" rx="2" class="s${i}"/><text x="${m.l + i * 130 + 16}" y="47">${esc(f)}</text>`,
    )
    .join("");
  const bars = rules
    .map((rule, gi) => {
      const gx = m.l + gi * group + (group - frameworks.length * (bw + 2)) / 2;
      const marks = frameworks
        .map((f, fi) => {
          const v = counts[f]?.[rule] ?? 0;
          const x = gx + fi * (bw + 2);
          return (
            bar(x, y(v), bw, m.t + ph - y(v), `s${fi}`, `${f} · ${rule}: ${v}`) +
            (v > 0
              ? `<text x="${x + bw / 2}" y="${y(v) - 4}" text-anchor="middle" class="muted" style="font-size:10px">${v}</text>`
              : "")
          );
        })
        .join("");
      return (
        marks +
        `<text x="${m.l + gi * group + group / 2}" y="${H - m.b + 18}" text-anchor="middle" class="muted">${esc(rule)}</text>`
      );
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Overreach findings per rule, by framework">${style(frameworks.length)}
<text x="${m.l}" y="20" class="title">Findings per rule</text>${legend}
${ticks}<line x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}" class="axis"/>${bars}</svg>`;
}
