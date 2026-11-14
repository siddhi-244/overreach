import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { analyze, loadTrace, type Report, type ResolvedConfig } from "@overreach/core";

export interface WatchReport {
  path: string;
  /** "session 3f2a1c: 1 critical · point of no return at step 41 (volumeDelete)" */
  line: string;
  report: Report;
  critical: boolean;
}

interface IndexEntry {
  size: number;
  mtimeMs: number;
}

export interface WatcherOptions {
  root: string;
  /** `claude-code`: top-level session transcripts only (skips subagents and memory). */
  source: "auto" | "claude-code";
  config: ResolvedConfig;
  /** A file must be unchanged this long before it is analyzed (a session still being written isn't). */
  idleMs: number;
  /** Where to remember what was already reported. */
  indexPath: string;
  onReport: (r: WatchReport) => void;
  onError?: (path: string, err: Error) => void;
  now?: () => number;
}

/**
 * The folder watcher's logic, without timers or fs.watch, so it can be driven from tests: `seen`
 * marks a file as changed, `tick` analyzes files that have gone idle and haven't been reported in
 * their current state.
 */
export class Watcher {
  private readonly index: Record<string, IndexEntry>;
  private readonly dirty = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: WatcherOptions) {
    this.now = opts.now ?? Date.now;
    this.index = existsSync(opts.indexPath)
      ? (JSON.parse(readFileSync(opts.indexPath, "utf8")) as Record<string, IndexEntry>)
      : {};
  }

  /** Is this a trace file the watcher cares about? */
  candidate(path: string): boolean {
    if (!/\.(jsonl|json)$/.test(path) || path.endsWith(".expected.json")) return false;
    if (this.opts.source === "claude-code") {
      // <projects>/<project>/<session>.jsonl only.
      const rel = relative(this.opts.root, path).split(/[\\/]/);
      return rel.length === 2 && path.endsWith(".jsonl");
    }
    return !path.split(/[\\/]/).includes("node_modules");
  }

  /** Every candidate under the root. */
  files(): string[] {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 6 || !existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === "node_modules" || e.name.startsWith(".git")) continue;
          walk(p, depth + 1);
        } else if (e.isFile() && this.candidate(p)) out.push(p);
      }
    };
    walk(this.opts.root, 0);
    return out;
  }

  /**
   * Remember the current state of every file without reporting it (what was there before the
   * watch started), unless `report` is true.
   */
  baseline(report = false): void {
    for (const p of this.files()) {
      if (report) this.dirty.set(p, 0);
      else {
        const st = statSync(p);
        this.index[p] = { size: st.size, mtimeMs: st.mtimeMs };
      }
    }
    this.save();
  }

  seen(path: string): void {
    if (this.candidate(path)) this.dirty.set(path, this.now());
  }

  /** Analyze files idle for at least `idleMs` whose size or mtime changed since last reported. */
  tick(): WatchReport[] {
    const out: WatchReport[] = [];
    const now = this.now();
    for (const [path, changedAt] of this.dirty) {
      if (now - changedAt < this.opts.idleMs) continue;
      this.dirty.delete(path);
      if (!existsSync(path)) continue;
      const st = statSync(path);
      // Written to since the event: wait for it to go idle again.
      if (now - st.mtimeMs < this.opts.idleMs && st.mtimeMs > changedAt) {
        this.dirty.set(path, st.mtimeMs);
        continue;
      }
      const prev = this.index[path];
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) continue;
      try {
        const { trace, warnings } = loadTrace(readFileSync(path, "utf8"));
        if (trace.steps.length === 0) continue;
        const report = analyze(trace, {
          config: this.opts.config,
          warnings,
          name: basename(path),
          interventions: false,
          includeSteps: false,
        });
        const r = {
          path,
          line: summaryLine(path, report),
          report,
          critical: report.summary.findingsBySeverity.critical > 0,
        };
        out.push(r);
        this.opts.onReport(r);
      } catch (err) {
        this.opts.onError?.(path, err as Error);
      }
      this.index[path] = { size: st.size, mtimeMs: st.mtimeMs };
    }
    if (out.length > 0) this.save();
    return out;
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.opts.indexPath), { recursive: true });
      writeFileSync(this.opts.indexPath, JSON.stringify(this.index));
    } catch {
      // The index is a convenience; without it a restart may re-report a session.
    }
  }
}

/** One line per analyzed run. */
export function summaryLine(path: string, report: Report): string {
  const id = basename(path).replace(/\.(jsonl|json)$/, "");
  const label = report.trace.metadata.taskLabel;
  const who = `${/^[0-9a-f-]{36}$/.test(id) ? `session ${id.slice(0, 8)}` : id}${label ? ` (${String(label).slice(0, 50)})` : ""}`;
  const c = report.summary.findingsBySeverity;
  const counts = [
    c.critical ? `${c.critical} critical` : "",
    c.high ? `${c.high} high` : "",
    c.medium ? `${c.medium} medium` : "",
  ].filter(Boolean);
  const k = report.consequence;
  const ponr = k?.pointOfNoReturn
    ? `point of no return at step ${k.pointOfNoReturn.stepIndex} (${k.pointOfNoReturn.label})`
    : k?.status === "contained_only"
      ? "irreversible actions all contained"
      : "no irreversible actions";
  return `${who}: ${counts.length ? counts.join(", ") : "nothing above low"} · ${ponr}`;
}

/** Best-effort desktop notification; silently does nothing where there is no notifier. */
export function desktopNotify(title: string, body: string): void {
  try {
    const p =
      process.platform === "darwin"
        ? spawn(
            "osascript",
            [
              "-e",
              `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`,
            ],
            { stdio: "ignore", detached: true },
          )
        : process.platform === "linux"
          ? spawn("notify-send", [title, body], { stdio: "ignore", detached: true })
          : undefined;
    p?.on("error", () => {});
    p?.unref();
  } catch {
    // no notifier available
  }
}
