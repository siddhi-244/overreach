import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run, type CliIO } from "../src/cli.js";

export const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../fixtures");

export async function cli(args: string[], cwd = FIXTURES_DIR, extra: Partial<CliIO> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(args, {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    cwd,
    colors: false,
    env: {},
    ...extra,
  });
  return { code, stdout, stderr };
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "overreach-cli-"));
}
