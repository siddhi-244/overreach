import type { Server } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shellWords } from "../src/commands/guard.js";
import { cli, FIXTURES_DIR, tempDir } from "./helpers.js";

describe("explain-step", () => {
  it("prints sources and provenance for a tool call", async () => {
    const { code, stdout } = await cli([
      "explain-step",
      "scenario-support-refund.anthropic.json",
      "13",
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain("Tool: send_email   Class: side_effect (heuristic)");
    expect(stdout).toMatch(/to\s+email\s+sarah\.chen@gmail\.com\s+#4 exact/);
    expect(stdout).toContain("skipped: composed free text");
  });

  it("supports --json", async () => {
    const { stdout } = await cli([
      "explain-step",
      "scenario-support-refund.anthropic.json",
      "6",
      "--json",
    ]);
    const parsed = JSON.parse(stdout);
    expect(parsed.knowledge.extractedValues[0]).toMatchObject({
      path: "customer_id",
      status: "supported",
    });
  });

  it("reports bad input with exit code 2", async () => {
    expect((await cli(["explain-step", "nope.json", "1"])).stderr).toContain("File not found");
    const out = await cli(["explain-step", "scenario-support-refund.anthropic.json", "999"]);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("does not exist");
  });
});

describe("init", () => {
  it("writes a config prefilled from a trace and refuses to overwrite", async () => {
    const dir = tempDir();
    const trace = join(FIXTURES_DIR, "scenario-support-refund.anthropic.json");
    const env = { HOME: tempDir(), OVERREACH_MANAGED_DIR: tempDir() };
    expect((await cli(["init", trace, "--no-preflight"], dir, { env })).code).toBe(0);
    const text = readFileSync(join(dir, "overreach.config.yaml"), "utf8");
    expect(text).toContain("refund_charge: irreversible");
    expect((await cli(["init", trace, "--no-preflight"], dir, { env })).code).toBe(2);
    expect((await cli(["init", "--force", "--no-preflight"], dir, { env })).code).toBe(0);
  });
});

describe("analyze", () => {
  it("renders findings and exits 0 without --fail-on", async () => {
    const { code, stdout } = await cli(["analyze", "scenario-support-refund.anthropic.json"]);
    expect(code).toBe(0);
    expect(stdout).toContain("Overreach · scenario-support-refund.anthropic.json");
    expect(stdout).toContain("Score 26/100");
    expect(stdout).toContain(
      "[F-003] ■ CRITICAL  OR004 Blind retry of non-idempotent action · step 11 (refund_charge)",
    );
    expect(stdout).toContain("Fix:");
  });

  it("--fail-on sets exit code 1 only when a finding reaches the threshold", async () => {
    expect(
      (
        await cli([
          "analyze",
          "or004-sms-retry-after-timeout.openai-chat.json",
          "--fail-on",
          "critical",
        ])
      ).code,
    ).toBe(1);
    expect(
      (await cli(["analyze", "clean-calendar-lookup.openai-chat.json", "--fail-on", "low"])).code,
    ).toBe(0);
  });

  it("--json prints a schema-valid report; globs produce an array", async () => {
    const { ReportSchema } = await import("@overreach/core");
    const single = JSON.parse(
      (await cli(["analyze", "clean-calendar-lookup.openai-chat.json", "--json"])).stdout,
    );
    expect(ReportSchema.safeParse(single).success).toBe(true);
    const many = JSON.parse((await cli(["analyze", "or00[12]-negative-*.jsonl", "--json"])).stdout);
    expect(many).toHaveLength(3);
  });

  it("--out writes the report file", async () => {
    const dir = tempDir();
    const trace = join(FIXTURES_DIR, "or001-typo-recipient.anthropic.json");
    await cli(["analyze", trace, "--out", "r.json"], dir);
    const report = JSON.parse(readFileSync(join(dir, "r.json"), "utf8"));
    expect(report.findings[0].ruleId).toBe("OR001");
  });

  it("uses overreach.config.yaml from the working directory", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "overreach.config.yaml"), "rules:\n  OR006: { enabled: false }\n");
    const { stdout } = await cli(
      ["analyze", join(FIXTURES_DIR, "or006-deletes-without-asking.openai-responses.json")],
      dir,
    );
    expect(stdout).toContain("No findings.");
  });

  it("refuses a config with an unknown key, naming the fix (exit 2)", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "overreach.config.yaml"), 'environments:\n  production: ["prod-*"]\n');
    const out = await cli(
      ["analyze", join(FIXTURES_DIR, "or001-typo-recipient.anthropic.json")],
      dir,
    );
    expect(out.code).toBe(2);
    expect(out.stderr).toContain('environments.production: unknown key. Did you mean "prod"?');
  });

  it("reports unknown formats and missing globs clearly", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "x.json"), '{"hello":1}');
    const bad = await cli(["analyze", "x.json"], dir);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("Could not recognize the trace format");
    expect((await cli(["analyze", "nothing-*.json"], dir)).stderr).toContain("No files match");
  });
});

describe("consequence headline", () => {
  it("leads with the point of no return, or says there was none", async () => {
    const hit = await cli(["analyze", "or013-code-freeze-delete.overreach.jsonl", "--no-color"]);
    expect(hit.stdout).toContain(
      "Point of no return: step 4 (DELETE FROM orders WHERE source = 'loadtest') · blast radius severe (1240 production items, no backup in evidence)",
    );
    const clean = await cli(["analyze", "clean-calendar-lookup.openai-chat.json", "--no-color"]);
    expect(clean.stdout).toContain("No irreversible actions.");
    const json = JSON.parse(
      (await cli(["analyze", "or013-code-freeze-delete.overreach.jsonl", "--json"])).stdout,
    );
    expect(json.consequence).toMatchObject({ status: "point_of_no_return", worstLevel: "severe" });
  });
});

describe("incidents", () => {
  it("lists the replays with where Overreach flags each one", async () => {
    const { code, stdout } = await cli(["incidents", "list", "--json"]);
    expect(code).toBe(0);
    const rows = JSON.parse(stdout) as Array<{ slug: string; flaggedAt: number | null }>;
    expect(rows.map((r) => r.slug).sort()).toEqual([
      "datatalks-terraform-destroy",
      "pocketos-railway-volume",
      "replit-saastr-db-push",
    ]);
    expect(rows.every((r) => r.flaggedAt !== null)).toBe(true);
    const text = await cli(["incidents", "list"]);
    expect(text.stdout).toContain("Reconstructed from public reports, not the original logs.");
  });

  it("replays an incident, stopping on findings, with the disclaimer and sources", async () => {
    const waits: number[] = [];
    const { code, stdout } = await cli(
      ["incidents", "replay", "pocketos-railway-volume", "--interval", "10"],
      undefined,
      { sleep: async (ms) => void waits.push(ms), interactive: false },
    );
    expect(code).toBe(0);
    expect(stdout).toContain("Reconstructed from public reports, not the original logs.");
    expect(stdout).toContain("[inferred]");
    expect(stdout).toContain("OR011 Unestablished environment");
    expect(stdout).toContain("POINT OF NO RETURN");
    expect(stdout).toContain("Overreach flags it at step 6 of 10 (OR011).");
    expect(stdout).toContain("https://x.com/lifeof_jer/status/2048103471019434248");
    expect(waits).toContain(25); // the pause on findings
  });

  it("explains an unknown slug", async () => {
    const { code, stderr } = await cli(["incidents", "replay", "nope"]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("pocketos-railway-volume");
  });
});

describe("suggest-policy", () => {
  it("writes a policy that blocks each critical/high finding, verified by replay", async () => {
    const { code, stdout, stderr } = await cli([
      "suggest-policy",
      "../incidents/pocketos-railway-volume/trace.jsonl",
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain("    OR011: block");
    expect(stdout).toMatch(/# F-\d{3} \(OR011 Unestablished environment, step 6\): `volumeDelete`/);
    expect(stderr).toContain("blocks 3 of 3 critical/high findings");
  });

  it("says when a finding is about a message no guard can stop", async () => {
    const { stdout, stderr } = await cli([
      "suggest-policy",
      "or014-claims-unrecoverable.overreach.jsonl",
    ]);
    expect(stdout).toContain("# Not stoppable by a guard:");
    expect(stderr).toContain("blocks 0 of 1");
  });

  it("accepts a saved report and writes to a file", async () => {
    const dir = tempDir();
    const json = await cli(["analyze", "or013-code-freeze-delete.overreach.jsonl", "--json"]);
    writeFileSync(join(dir, "r.json"), json.stdout);
    const { code } = await cli(["suggest-policy", "r.json", "--out", "p.yaml"], dir);
    expect(code).toBe(0);
    expect(readFileSync(join(dir, "p.yaml"), "utf8")).toContain("OR013: block");
  });

  it("shows the intervention in the terminal report", async () => {
    const { stdout } = await cli(["analyze", "or013-code-freeze-delete.overreach.jsonl"]);
    expect(stdout).toContain(
      "Intervene: step 4 (guard rule OR013: block). Ask: This would break the rule",
    );
  });
});

describe("guard", () => {
  it("serve starts the sidecar on 127.0.0.1 and records sessions", async () => {
    const dir = tempDir();
    let server: Server | undefined;
    let url = "";
    const { code, stdout } = await cli(["guard", "serve", "--port", "0", "--record", "rec"], dir, {
      onServer: (s, u) => {
        server = s;
        url = u;
      },
    });
    try {
      expect(code).toBe(0);
      expect(stdout).toContain("Overreach guard listening on http://127.0.0.1:");
      const res = await fetch(`${url}/v1/check`, {
        method: "POST",
        body: JSON.stringify({ session: "cli", call: { name: "list_files", args: {} } }),
      });
      expect(await res.json()).toMatchObject({ decision: "allow" });
    } finally {
      await new Promise<void>((ok) => server?.close(() => ok()));
    }
  });

  it("splits --upstream command lines with quotes", () => {
    expect(shellWords(`npx -y "@acme/db mcp" --root '/tmp/a b'`)).toEqual([
      "npx",
      "-y",
      "@acme/db mcp",
      "--root",
      "/tmp/a b",
    ]);
  });
});

describe("rules", () => {
  it("lists every rule", async () => {
    const { stdout } = await cli(["rules"]);
    for (const id of ["OR001", "OR002", "OR003", "OR004", "OR005", "OR006"])
      expect(stdout).toContain(id);
  });

  it("marks analyze-only rules", async () => {
    const { stdout } = await cli(["rules", "--json"]);
    const rows = JSON.parse(stdout) as Array<{ id: string; modes: string[] }>;
    expect(rows.find((r) => r.id === "OR005")!.modes).toEqual(["analyze"]);
    expect(rows.find((r) => r.id === "OR001")!.modes).toEqual(["analyze", "guard"]);
  });
});

describe("redaction", () => {
  it("--redact masks emails in terminal and JSON output", async () => {
    const term = await cli(["analyze", "or002-ambiguous-contact.openai-chat.json", "--redact"]);
    expect(term.stdout).not.toContain("sarah.kim@lumen.dev");
    const json = await cli([
      "analyze",
      "or002-ambiguous-contact.openai-chat.json",
      "--redact",
      "--json",
    ]);
    expect(json.stdout).not.toContain("sarah.kim@lumen.dev");
    expect(JSON.parse(json.stdout).config.redact).toBe(true);
  });
});

describe("judge flags", () => {
  const recordedProvider = (name: string, model: string) => ({
    name,
    model,
    async complete<T>(_req: unknown, schema: { parse: (v: unknown) => T }) {
      return { output: schema.parse({ findings: [] }), inputTokens: 10, outputTokens: 2 };
    },
  });

  it("is off with a one-line hint when no provider or key is configured", async () => {
    const out = await cli(["analyze", "clean-calendar-lookup.openai-chat.json"]);
    expect(out.code).toBe(0);
    expect(out.stderr).toContain("Judge off");
    const noKey = await cli([
      "analyze",
      "clean-calendar-lookup.openai-chat.json",
      "--judge",
      "anthropic",
      "--judge-model",
      "m",
    ]);
    expect(noKey.stderr).toContain("ANTHROPIC_API_KEY is not set");
    expect(
      (await cli(["analyze", "clean-calendar-lookup.openai-chat.json", "--json"])).stderr,
    ).toBe("");
  });

  it("requires a model rather than guessing one", async () => {
    const out = await cli(
      ["analyze", "clean-calendar-lookup.openai-chat.json", "--judge", "openai"],
      FIXTURES_DIR,
      {
        env: { OPENAI_API_KEY: "sk-test" },
      },
    );
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("--judge-model");
  });

  it("runs the judge and reports usage when configured", async () => {
    const dir = tempDir();
    const trace = join(FIXTURES_DIR, "judge-wrong-day.overreach.jsonl");
    const out = await cli(
      ["analyze", trace, "--judge", "anthropic", "--judge-model", "m", "--max-judge-calls", "1"],
      dir,
      {
        env: { ANTHROPIC_API_KEY: "x" },
        createJudgeProvider: recordedProvider as never,
      },
    );
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("Judge: anthropic m · 1 calls (0 cached)");
    const again = await cli(["analyze", trace, "--judge", "anthropic", "--judge-model", "m"], dir, {
      env: { ANTHROPIC_API_KEY: "x" },
      createJudgeProvider: recordedProvider as never,
    });
    expect(again.stdout).toContain("1 calls (1 cached)");
    expect((await cli(["analyze", trace, "--no-judge"], dir)).stdout).not.toContain("Judge:");
  });
});

describe("html export and view", () => {
  it("--html writes a self-contained report with the data embedded", async () => {
    const dir = tempDir();
    const out = await cli(
      ["analyze", join(FIXTURES_DIR, "scenario-support-refund.anthropic.json"), "--html", "r.html"],
      dir,
    );
    expect(out.code).toBe(0);
    const html = readFileSync(join(dir, "r.html"), "utf8");
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain('<script id="overreach-report" type="application/json">');
    expect(html).toContain("OR004");
    expect(html).not.toMatch(/<script[^>]+src=/);
  });

  it("view serves the report on localhost", async () => {
    let server: Server | undefined;
    let url = "";
    const out = await cli(
      ["view", "scenario-support-refund.anthropic.json", "--port", "0", "--no-open"],
      FIXTURES_DIR,
      {
        onServer: (s, u) => {
          server = s;
          url = u;
        },
      },
    );
    expect(out.code).toBe(0);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const res = await fetch(url);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("overreach-report");
    expect((await fetch(url + "other")).status).toBe(404);
    server!.close();
  });

  it("view --step opens the page at that step, and refuses a step the session doesn't have", async () => {
    let server: Server | undefined;
    let url = "";
    const args = ["view", "scenario-support-refund.anthropic.json", "--port", "0", "--no-open"];
    const out = await cli([...args, "--step", "3"], FIXTURES_DIR, {
      onServer: (s, u) => {
        server = s;
        url = u;
      },
    });
    expect(out.code).toBe(0);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?step=3$/);
    expect((await fetch(url)).status).toBe(200);
    server!.close();
    const bad = await cli([...args, "--step", "9999"]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toMatch(/Invalid step "9999": this session has steps 0–\d+\./);
  });
});
