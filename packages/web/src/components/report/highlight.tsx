import type { ReactNode } from "react";

export interface Highlight {
  start: number;
  end: number;
  className: string;
  title?: string;
}

/** Wrap character ranges of `text` in <mark>. Overlapping ranges: the earliest-starting wins. */
export function highlight(text: string, ranges: Highlight[]): ReactNode[] {
  const sorted = ranges
    .filter((r) => r.end > r.start && r.start < text.length)
    .sort((a, b) => a.start - b.start);
  const out: ReactNode[] = [];
  let pos = 0;
  sorted.forEach((r, i) => {
    if (r.start < pos) return;
    if (r.start > pos) out.push(text.slice(pos, r.start));
    out.push(
      <mark key={i} className={r.className} title={r.title}>
        {text.slice(r.start, r.end)}
      </mark>,
    );
    pos = r.end;
  });
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}
