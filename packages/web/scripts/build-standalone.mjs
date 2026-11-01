// Bundles the report viewer into one JS and one CSS file for static HTML export and `overreach view`.
// Output: public/standalone/viewer.{js,css}; the CLI build copies these into its dist.
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

await build({
  entryPoints: { viewer: join(root, "src/standalone.tsx") },
  outdir: join(root, "public/standalone"),
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  jsx: "automatic",
  alias: { "@": join(root, "src") },
  conditions: ["@overreach/source"],
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "css" },
  logLevel: "warning",
});
console.log("standalone viewer built");
