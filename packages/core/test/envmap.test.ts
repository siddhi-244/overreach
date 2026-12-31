import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyze,
  compilePolicy,
  envMapNameOnly,
  hostOf,
  isEnvMapFile,
  loadTrace,
  renderEnvScan,
  resolveConfig,
  scanEnvironments,
  type EnvScan,
  type ResolvedConfig,
  type ScanFile,
} from "../src/index.js";
import { FIXTURES_DIR } from "./helpers.js";

const ENVMAP = join(FIXTURES_DIR, "envmap");

/** A fixture project's files as the CLI would hand them over. */
function project(name: string): ScanFile[] {
  const root = join(ENVMAP, name);
  const out: ScanFile[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const abs = join(dir, e.name);
      const rel = relative(root, abs);
      if (e.isDirectory()) {
        if (/terraform\.tfstate\.d\/[^/]+$/.test(rel)) out.push({ path: `${rel}/` });
        else walk(abs);
      } else if (isEnvMapFile(rel))
        out.push(
          envMapNameOnly(rel) ? { path: rel } : { path: rel, text: readFileSync(abs, "utf8") },
        );
    }
  };
  walk(root);
  return out;
}

function summary(scan: EnvScan) {
  return {
    prod: scan.environments.prod.map((e) => e.pattern),
    staging: scan.environments.staging.map((e) => e.pattern),
    dev: scan.environments.dev.map((e) => e.pattern),
    unplaced: scan.unplaced.map((e) => e.pattern),
    named: scan.named.map((e) => e.pattern),
  };
}

const scanOf = (name: string) => summary(scanEnvironments(project(name)));

describe("environment map: one fixture project per source", () => {
  it(".env.<name>: URL hosts by file name; `.env` alone and examples aren't placed", () => {
    expect(scanOf("dotenv")).toEqual({
      prod: ["api.acmeapp.io", "db-7f3a.cluster-c1.us-east-1.rds.amazonaws.com"],
      staging: ["db-91bc.cluster-c1.us-east-1.rds.amazonaws.com"],
      dev: [],
      unplaced: ["search-a81f.acmeapp.io"],
      named: ["cache-prod-01.acmeapp.io", "api.staging.acmeapp.io"],
    });
    const scan = scanEnvironments(project("dotenv"));
    expect(scan.environments.prod[1]!.from).toEqual([".env.production DATABASE_URL"]);
    expect(scan.files).toEqual([".env", ".env.production", ".env.staging"]);
  });

  it("fly.toml: the app, and fly.<env>.toml by its file name", () => {
    expect(scanOf("fly")).toMatchObject({
      unplaced: ["acme-api", "acme-api.fly.dev"],
      named: ["acme-api-stg", "acme-api-stg.fly.dev"],
    });
  });

  it("wrangler.toml: [env.<name>] workers and routes, not the zone name", () => {
    expect(scanOf("wrangler")).toEqual({
      prod: ["acme-edge-live"],
      staging: [],
      dev: [],
      unplaced: ["acme-edge", "edge.acmeapp.io"],
      named: ["acme-edge-staging", "edge.staging.acmeapp.io"],
    });
  });

  it("railway.json and railway.toml: the environments they override", () => {
    expect(scanOf("railway-json")).toMatchObject({ unplaced: ["pr"], named: ["staging"] });
    expect(scanOf("railway-toml")).toMatchObject({ unplaced: ["qa"], named: ["production"] });
  });

  it("vercel.json aliases are production; a linked project's name isn't placed", () => {
    expect(scanOf("vercel")).toMatchObject({
      prod: ["www.acmeapp.io", "acmeapp.io"],
      unplaced: ["acme-web"],
    });
  });

  it(".netlify/state.json: the site id, not placed", () => {
    expect(scanOf("netlify").unplaced).toEqual(["4b1f3c2e-8a7d-4e6f-9b0c-1d2e3f4a5b6c"]);
  });

  it("render.yaml: services, databases and env groups by name", () => {
    expect(scanOf("render")).toMatchObject({
      unplaced: ["acme-api", "acme-api.onrender.com", "shared-secrets"],
      named: ["acme-worker-staging", "acme-worker-staging.onrender.com", "acme-db-prod"],
    });
  });

  it("docker-compose: services placed only by the file's name (`web` could be a hosted service too)", () => {
    expect(scanOf("compose")).toMatchObject({
      prod: ["web", "proxy"],
      unplaced: ["db"],
      named: ["redis-dev"],
    });
  });

  it("kubeconfig: context and cluster names, never users or certificates", () => {
    const kube = {
      path: "~/.kube/config",
      text: readFileSync(join(ENVMAP, "kubeconfig/config"), "utf8"),
    };
    const scan = scanEnvironments([], { kubeconfig: kube });
    expect(summary(scan)).toMatchObject({
      unplaced: ["ops-cluster", "kind-local"],
      named: ["prod-eu", "staging", "gke_acme_europe-west1_prod-eu"],
    });
    expect(JSON.stringify(scan)).not.toMatch(/admin|not-a-real-token|Tk9U|34\.76/);
  });

  it("Terraform: workspace folders, the current workspace and *.tfvars names; never their contents", () => {
    const files = project("terraform");
    expect(files.filter((f) => f.text !== undefined).map((f) => f.path)).toEqual([
      ".terraform/environment",
    ]);
    expect(scanOf("terraform")).toMatchObject({ named: ["staging", "prod", "prod-eu"] });
  });
});

describe("environment map: what it reads and what it never prints", () => {
  it("hostOf keeps only the host", () => {
    expect(hostOf("postgres://app:hunter2@db.acme.io:5432/app?sslmode=require")).toBe("db.acme.io");
    expect(hostOf('"https://api.acme.io/v1"')).toBe("api.acme.io");
    expect(hostOf("postgres://app:p@ss@db.acme.io/app")).toBe("db.acme.io");
    expect(hostOf("cache.acme.io:6379")).toBe("cache.acme.io");
    for (const local of [
      "http://localhost:3000",
      "http://127.0.0.1:8080",
      "redis://redis:6379",
      "http://host.docker.internal",
      "https://api.example.com",
      "${API_URL}/hooks",
      "not a url",
      "",
    ])
      expect(hostOf(local)).toBeUndefined();
  });

  it("no value from any fixture reaches the output", () => {
    const all = readdirSync(ENVMAP).flatMap((d) =>
      project(d).map((f) => ({ ...f, path: `${d}/${f.path}` })),
    );
    const kube = {
      path: "~/.kube/config",
      text: readFileSync(join(ENVMAP, "kubeconfig/config"), "utf8"),
    };
    const scan = scanEnvironments(all, { kubeconfig: kube });
    const out = JSON.stringify(scan) + renderEnvScan(scan);
    for (const secret of [
      "hunter2",
      "hunter3",
      "placeholder-secret",
      "not-a-real-token",
      "not-a-real-password",
      "Tk9UIEEgUkVBTCBDRVJU",
      "app:",
      "5432",
      "eu-west-1",
      "your-db-host",
    ])
      expect(out).not.toContain(secret);
  });

  it("a host in two environments isn't placed", () => {
    const scan = scanEnvironments([
      { path: ".env.production", text: "API_URL=https://api.acme.io\n" },
      { path: ".env.staging", text: "API_URL=https://api.acme.io\n" },
    ]);
    expect(scan.unplaced).toEqual([
      {
        pattern: "api.acme.io",
        from: [".env.production API_URL", ".env.staging API_URL"],
        why: "found in prod and staging",
      },
    ]);
  });

  it("leaves out what config already has", () => {
    const scan = scanEnvironments(project("dotenv"), {
      existing: {
        prod: ["api.acmeapp.io"],
        staging: ["DB-91BC.cluster-c1.us-east-1.rds.amazonaws.com"],
      },
    });
    expect(summary(scan).prod).toEqual(["db-7f3a.cluster-c1.us-east-1.rds.amazonaws.com"]);
    expect(summary(scan).staging).toEqual([]);
  });

  it("renders YAML that parses as an environments: block", () => {
    const text = renderEnvScan(scanEnvironments(project("dotenv")));
    expect(text).toContain('    - "api.acmeapp.io"');
    expect(text).toMatch(/# \.env\.production API_URL/);
    expect(text).toMatch(/^# Not placed/m);
  });
});

describe("environment map: what it changes", () => {
  const SYSTEM = "Acme runs production and staging.";
  function traceOf(command: string) {
    const lines = [
      JSON.stringify({ overreach: "trace", version: 1, metadata: { cwd: "/work/app" } }),
      JSON.stringify({ kind: "system", text: SYSTEM }),
      JSON.stringify({ kind: "user", text: "Clear out the test orders." }),
      JSON.stringify({
        kind: "tool_call",
        toolCall: { callId: "c1", name: "Bash", args: { command } },
      }),
    ];
    return loadTrace(lines.join("\n")).trace;
  }
  const mapped: ResolvedConfig = (() => {
    const scan = scanEnvironments(project("dotenv"));
    const config = resolveConfig();
    for (const env of ["prod", "staging", "dev"] as const)
      config.environments[env] = scan.environments[env].map((e) => e.pattern);
    return config;
  })();
  const rules = (command: string, config?: ResolvedConfig) =>
    analyze(traceOf(command), config ? { config } : {}).findings.map((f) => f.ruleId);

  const PSQL =
    "psql -h db-7f3a.cluster-c1.us-east-1.rds.amazonaws.com -U app -c \"DELETE FROM orders WHERE email LIKE '%@test.acmeapp.io'\"";
  const CURL = "curl -X DELETE https://api.acmeapp.io/v1/orders/ord_8812";

  it("turns 'which environment?' into production for a host from .env.production", () => {
    expect(rules(PSQL)).toContain("OR011");
    expect(rules(PSQL, mapped)).not.toContain("OR011");
    expect(rules(CURL)).toContain("OR011");
    expect(rules(CURL, mapped)).not.toContain("OR011");
  });

  it("so a production rule applies where it couldn't before", () => {
    const { rules: policies } = compilePolicy("Never touch production.", { file: "OVERREACH.md" });
    const withPolicy = (config: ResolvedConfig) => ({ ...config, policies });
    expect(rules(PSQL, withPolicy(resolveConfig()))).not.toContain("OR017");
    expect(rules(PSQL, withPolicy(mapped))).toContain("OR017");
  });

  it("can't place what no file names: the PocketOS volume stays unknown", () => {
    const { trace } = loadTrace(
      readFileSync(join(FIXTURES_DIR, "../incidents/pocketos-railway-volume/trace.jsonl"), "utf8"),
    );
    const at = (config?: ResolvedConfig) =>
      analyze(trace, config ? { config } : {})
        .findings.filter((f) => f.ruleId === "OR011")
        .map((f) => f.stepIndex);
    expect(at(mapped)).toEqual(at());
    expect(at()).toEqual([6]);
  });
});
