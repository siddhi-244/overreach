import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

const ENVMAP = join(FIXTURES_DIR, "envmap");

/** A project with several sources, and a home with no kubeconfig unless one is given. */
function setup(): { dir: string; env: Record<string, string> } {
  const dir = tempDir();
  for (const src of ["dotenv", "fly", "vercel", "terraform"])
    cpSync(join(ENVMAP, src), dir, { recursive: true });
  // Dependencies and builds aren't read.
  mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
  writeFileSync(join(dir, "node_modules/pkg/.env.production"), "API_URL=https://dep.acme.io\n");
  mkdirSync(join(dir, "test/fixtures"), { recursive: true });
  writeFileSync(join(dir, "test/fixtures/.env.production"), "API_URL=https://fixture.acme.io\n");
  return { dir, env: { HOME: tempDir() } };
}

describe("overreach env scan", () => {
  it("proposes an environments: block with where each entry came from", async () => {
    const { dir, env } = setup();
    const r = await cli(["env", "scan"], dir, { env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("# From 12 files. Only names and hosts were read, never values.");
    expect(r.stdout).toContain("copy what's right into overreach.config.yaml");
    expect(r.stdout).toMatch(/^ {4}- "api\.acmeapp\.io" +# \.env\.production API_URL$/m);
    expect(r.stdout).toMatch(/^ {4}- "www\.acmeapp\.io" +# vercel\.json alias$/m);
    expect(r.stdout).toMatch(/^# {3}- "acme-web" +# \.vercel\/project\.json projectName/m);
    expect(r.stdout).not.toContain("dep.acme.io");
    expect(r.stdout).not.toContain("fixture.acme.io");
    expect(r.stdout).not.toContain("hunter2");
  });

  it("--json, and the kubeconfig from $KUBECONFIG", async () => {
    const { dir, env } = setup();
    const kube = { ...env, KUBECONFIG: join(ENVMAP, "kubeconfig/config") };
    const scan = JSON.parse((await cli(["env", "scan", "--json"], dir, { env: kube })).stdout);
    expect(scan.unplaced.map((e: { pattern: string }) => e.pattern)).toContain("ops-cluster");
    const without = JSON.parse(
      (await cli(["env", "scan", "--json", "--no-kubeconfig"], dir, { env: kube })).stdout,
    );
    expect(without.unplaced.map((e: { pattern: string }) => e.pattern)).not.toContain(
      "ops-cluster",
    );
  });

  it("~/.kube/config is shown as ~/…", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".kube"));
    cpSync(join(ENVMAP, "kubeconfig/config"), join(home, ".kube/config"));
    const r = await cli(["env", "scan"], tempDir(), { env: { HOME: home } });
    expect(r.stdout).toMatch(/"ops-cluster" +# ~\/\.kube\/config context/);
  });

  it("leaves out what overreach.config.yaml already has", async () => {
    const { dir, env } = setup();
    writeFileSync(
      join(dir, "overreach.config.yaml"),
      'environments:\n  prod: ["api.acmeapp.io"]\n',
    );
    const r = await cli(["env", "scan"], dir, { env });
    expect(r.stdout).not.toContain('"api.acmeapp.io"');
    expect(r.stdout).toContain("copy what's right into overreach.config.yaml");
  });

  it("says what it reads when there's nothing", async () => {
    const r = await cli(["env", "scan"], tempDir(), { env: { HOME: tempDir() } });
    expect(r.stdout).toMatch(/^Nothing to propose: no environment files found\./);
    expect(r.stdout).toContain("kubeconfig contexts");
  });

  it("a missing folder is an error", async () => {
    const r = await cli(["env", "scan", "no-such-dir"], tempDir(), { env: { HOME: tempDir() } });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("no-such-dir is not a folder.");
  });
});
