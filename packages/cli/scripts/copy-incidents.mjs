// Copies the incident replay library into dist/incidents so `overreach incidents` works from
// the published package.
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "../../incidents");
const out = join(root, "dist/incidents");
rmSync(out, { recursive: true, force: true });
if (existsSync(src)) cpSync(src, out, { recursive: true });
console.log("incidents copied to dist/incidents");
