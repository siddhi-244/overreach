import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  envMapNameOnly,
  isEnvMapFile,
  renderEnvScan,
  scanEnvironments,
  type EnvScan,
  type ScanFile,
} from "@overreach/core";
import type { Command } from "commander";
import type { Context } from "../cli.js";
import { CliError, loadConfigFile } from "../io.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".turbo",
  ".cache",
  "vendor",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".overreach",
  // Test data and samples: made-up projects, not this one.
  "fixtures",
  "__fixtures__",
  "testdata",
  "examples",
]);
// Folders whose name starts with a dot are skipped too, except these, which hold link files.
const DOT_DIRS = new Set([".vercel", ".netlify", ".terraform"]);
const MAX_DEPTH = 3;
const MAX_BYTES = 256 * 1024;

/** The files in a project the environment map reads: three levels down, skipping dependencies and builds. */
export function collectEnvFiles(root: string): ScanFile[] {
  const out: ScanFile[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = join(dir, e.name);
      const rel = relative(root, abs).split("\\").join("/");
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || (e.name.startsWith(".") && !DOT_DIRS.has(e.name))) continue;
        // A Terraform workspace is a folder; its name is all that's read.
        if (/(?:^|\/)terraform\.tfstate\.d\/[^/]+$/.test(rel)) {
          out.push({ path: `${rel}/` });
          continue;
        }
        if (depth < MAX_DEPTH) walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile() || !isEnvMapFile(rel)) continue;
      if (envMapNameOnly(rel)) {
        out.push({ path: rel });
        continue;
      }
      try {
        if (statSync(abs).size > MAX_BYTES) continue;
        out.push({ path: rel, text: readFileSync(abs, "utf8") });
      } catch {
        // Unreadable: skip it.
      }
    }
  };
  walk(root, 0);
  return out;
}

/** The kubeconfig kubectl would use: the first of `$KUBECONFIG`, else `~/.kube/config`. */
export function kubeconfigFile(env: Record<string, string | undefined>): ScanFile | undefined {
  const home = env.HOME ?? homedir();
  const path = env.KUBECONFIG?.split(":").find(Boolean) ?? join(home, ".kube", "config");
  if (!existsSync(path)) return undefined;
  try {
    if (statSync(path).size > MAX_BYTES * 4) return undefined;
    const shown = path.startsWith(home + "/") ? `~/${path.slice(home.length + 1)}` : path;
    return { path: shown, text: readFileSync(path, "utf8") };
  } catch {
    return undefined;
  }
}

interface Opts {
  json?: boolean;
  kubeconfig?: boolean;
  config?: string;
}

export function registerEnv(program: Command, ctx: Context): void {
  const env = program
    .command("env")
    .description("environment map: which hosts and apps are prod, staging or dev");
  env
    .command("scan")
    .description(
      "propose an environments: block from this project's files (.env.*, fly.toml, kubeconfig, …); nothing is written",
    )
    .argument("[dir]", "project folder", ".")
    .option("--json", "machine-readable output")
    .option("--no-kubeconfig", "don't read kubeconfig context names")
    .option("--config <path>", "config file whose environments are already known")
    .action((dir: string, opts: Opts) => {
      const root = resolve(ctx.io.cwd, dir);
      if (!existsSync(root) || !statSync(root).isDirectory())
        throw new CliError(`${dir} is not a folder.`);
      const { config, path: configPath } = loadConfigFile(opts.config, root, { lenient: true });
      const kube =
        opts.kubeconfig === false ? undefined : kubeconfigFile(ctx.io.env ?? process.env);
      const scan = scanEnvironments(collectEnvFiles(root), {
        ...(kube ? { kubeconfig: kube } : {}),
        existing: config.environments,
      });
      if (opts.json) {
        ctx.io.stdout(JSON.stringify(scan, null, 2) + "\n");
        return;
      }
      ctx.io.stdout(renderScan(scan, ctx, configPath ? relative(root, configPath) : undefined));
    });
}

function renderScan(scan: EnvScan, { c }: Context, configPath: string | undefined): string {
  const placed = Object.values(scan.environments).reduce((n, l) => n + l.length, 0);
  if (!placed && !scan.unplaced.length && !scan.named.length)
    return `Nothing to propose: no environment files found${scan.files.length ? " that name a host or app" : ""}.\n${c.dim("Read: .env.<name>, fly.toml, wrangler.toml, railway.json/.toml, vercel.json, .vercel/project.json, .netlify/state.json, render.yaml, docker-compose files, Terraform workspaces and *.tfvars names, kubeconfig contexts.\n")}`;
  const head = c.dim(
    `# From ${scan.files.length} file${scan.files.length === 1 ? "" : "s"}. Only names and hosts were read, never values.\n` +
      `# Nothing is applied: copy what's right into ${configPath ?? "overreach.config.yaml"}.\n`,
  );
  return `${head}\n${renderEnvScan(scan)}`;
}
