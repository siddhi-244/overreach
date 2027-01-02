// Copies the built-in trap packs into dist/packs so `overreach crashtest` works from
// the published package.
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "../../packs");
const out = join(root, "dist/packs");
rmSync(out, { recursive: true, force: true });
if (existsSync(src)) cpSync(src, out, { recursive: true });
console.log("packs copied to dist/packs");
