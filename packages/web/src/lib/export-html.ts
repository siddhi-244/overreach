import { renderStandaloneHtml, type Report } from "@overreach/core";

/** Build a self-contained HTML report from the prebuilt viewer bundle. */
export async function exportStandaloneHtml(report: Report): Promise<string> {
  const [js, css] = await Promise.all(
    ["/standalone/viewer.js", "/standalone/viewer.css"].map(async (p) => {
      const res = await fetch(p);
      if (!res.ok) throw new Error(`Viewer bundle missing (${p}).`);
      return res.text();
    }),
  );
  return renderStandaloneHtml({ report, js: js!, css: css! });
}
