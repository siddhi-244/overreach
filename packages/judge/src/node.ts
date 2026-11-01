import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JudgeCache } from "./cache.js";

/** Disk cache at `.overreach/cache/<sha256>.json`. Corrupt entries are treated as misses. */
export class DiskCache implements JudgeCache {
  constructor(readonly dir = join(process.cwd(), ".overreach", "cache")) {}

  async get(key: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(join(this.dir, `${key}.json`), "utf8")) as unknown;
    } catch {
      return undefined;
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, `${key}.json`), JSON.stringify(value));
  }
}

export * from "./index.js";
