import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderStandaloneHtml, type Report } from "@overreach/core";
import { CliError } from "./io.js";

/** Locate the prebuilt viewer bundle: next to the built CLI, or in the web package during development. */
export function findViewer(): { js: string; css: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "viewer"),
    join(here, "../dist/viewer"),
    join(here, "../../web/public/standalone"),
  ];
  for (const dir of candidates) {
    const js = join(dir, "viewer.js");
    const css = join(dir, "viewer.css");
    if (existsSync(js) && existsSync(css))
      return { js: readFileSync(js, "utf8"), css: readFileSync(css, "utf8") };
  }
  throw new CliError(
    "The report viewer bundle is missing. Rebuild the CLI (pnpm --filter @overreach/cli build).",
  );
}

export function reportHtml(report: Report): string {
  return renderStandaloneHtml({ report, ...findViewer() });
}
