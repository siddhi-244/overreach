// Builds the standalone report viewer (from packages/web) and copies it into dist/viewer
// so `overreach analyze --html` and `overreach view` work from the published package.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(root, "../web");
execFileSync(process.execPath, [join(web, "scripts/build-standalone.mjs")], { stdio: "inherit" });
mkdirSync(join(root, "dist/viewer"), { recursive: true });
for (const f of ["viewer.js", "viewer.css"])
  copyFileSync(join(web, "public/standalone", f), join(root, "dist/viewer", f));
console.log("viewer copied to dist/viewer");
