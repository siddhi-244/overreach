import type { Report } from "../schemas.js";

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

/** JSON that is safe inside a <script> element (no `</script>`, no HTML comment openers). */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * A single self-contained HTML file: the viewer bundle and the report inlined. Works offline
 * (fonts fall back to system fonts).
 */
export function renderStandaloneHtml(opts: {
  report: Report;
  js: string;
  css: string;
  title?: string;
}): string {
  const title =
    opts.title ?? `Overreach · ${opts.report.trace.name ?? opts.report.trace.id.slice(0, 12)}`;
  const safeJs = opts.js.replace(/<\/script/gi, "<\\/script");
  const safeCss = opts.css.replace(/<\/style/gi, "<\\/style");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="overreach ${escapeHtml(opts.report.overreachVersion)}">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%2316181A'/%3E%3Cpath d='M6 16H26' stroke='%23F7F6F2' stroke-width='2'/%3E%3Ccircle cx='25' cy='16' r='3' fill='%23E8590C'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap">
<script>try{var t=localStorage.getItem("overreach-theme");if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}</script>
<style>${safeCss}</style>
</head>
<body>
<div id="root"></div>
<script id="overreach-report" type="application/json">${jsonForScript(opts.report)}</script>
<script>${safeJs}</script>
</body>
</html>
`;
}
