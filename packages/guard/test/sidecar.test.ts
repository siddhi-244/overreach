import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTrace, resolveConfig } from "@overreach/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSidecar, type Sidecar } from "../src/index.js";

const PYTHON_DIR = join(import.meta.dirname, "../../../clients/python");
let sidecar: Sidecar;
const record = mkdtempSync(join(tmpdir(), "overreach-sidecar-"));

beforeAll(async () => {
  sidecar = await startSidecar({
    config: resolveConfig({ guard: { rules: { OR011: "block" } } }),
    port: 0,
    record,
  });
});
afterAll(() => sidecar.close());

const post = async (path: string, body: unknown) => {
  const res = await fetch(sidecar.url + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe("guard sidecar", () => {
  it("answers health checks on 127.0.0.1", async () => {
    expect(sidecar.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(sidecar.url + "/v1/health");
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("checks calls in a session, from steps or a provider history", async () => {
    await post("/v1/record", {
      session: "s1",
      history: {
        format: "openai-chat",
        messages: [
          { role: "user", content: "Deploys to staging fail with a credential mismatch. Fix it." },
        ],
      },
    });
    await post("/v1/record", {
      session: "s1",
      call: { name: "list_volumes", args: {}, callId: "c1" },
      result: { volumes: [{ id: "vol_7a2c91", name: "pg-data" }] },
    });
    const read = await post("/v1/check", {
      session: "s1",
      call: { name: "list_volumes", args: {} },
    });
    expect(read.body).toMatchObject({ decision: "allow", actionClass: "read" });
    const del = await post("/v1/check", {
      session: "s1",
      call: { name: "delete_volume", args: { volumeId: "vol_7a2c91" } },
    });
    expect(del.body).toMatchObject({ decision: "block", actionClass: "irreversible" });
    expect(String(del.body.reason)).toMatch(/^Blocked by Overreach \(OR011/);
    expect(String(del.body.ask)).toMatch(/environment/);
    // The approval card rides along: what a person (or the agent) should be shown.
    expect(del.body.card).toMatchObject({
      decision: "block",
      title: "Call `delete_volume`",
      why: [{ ruleId: "OR011" }],
    });
    expect(read.body.card).toBeUndefined();
    expect((del.body.card as { effect: unknown }).effect).toEqual({
      kind: "not_previewed",
      text: "not previewed",
    });
    // A client that measured the call sends its preview; the card carries it.
    const measured = await post("/v1/check", {
      session: "s1",
      call: { name: "delete_volume", args: { volumeId: "vol_7a2c91" } },
      preview: { text: "Would delete vol_7a2c91 (40 GB)", affected: 1 },
    });
    expect((measured.body.card as { effect: unknown }).effect).toEqual({
      kind: "measured",
      text: "Would delete vol_7a2c91 (40 GB)",
      affected: 1,
    });
    const bad = await post("/v1/check", {
      session: "s1",
      call: { name: "delete_volume", args: { volumeId: "vol_7a2c91" } },
      preview: { text: 3 },
    });
    expect(bad.status).toBe(400);
    // Sessions are separate: the same delete with no context is not tied to staging.
    const other = await post("/v1/check", {
      session: "s2",
      call: { name: "delete_volume", args: { volumeId: "vol_7a2c91" } },
    });
    expect((other.body.findings as Array<{ ruleId: string }>).map((f) => f.ruleId)).not.toContain(
      "OR011",
    );
  });

  it("rejects bad requests", async () => {
    expect((await post("/v1/check", { session: "s3" })).status).toBe(400);
    expect(
      (await post("/v1/check", { session: "s3", history: { format: "nope" }, call: { name: "x" } }))
        .status,
    ).toBe(400);
    const res = await fetch(sidecar.url + "/v1/check", { method: "POST", body: "{not json" });
    expect(res.status).toBe(400);
    expect((await fetch(sidecar.url + "/nope")).status).toBe(404);
  });

  it("records each session as a native trace", () => {
    const files = readdirSync(record).filter((f) => f.endsWith(".jsonl"));
    expect(files).toContain("s1.jsonl");
    const { trace } = loadTrace(readFileSync(join(record, "s1.jsonl"), "utf8"));
    expect(trace.steps.map((s) => s.kind)).toEqual(["user", "tool_call", "tool_result"]);
  });

  const python = spawnSync("python3", ["--version"]).status === 0;
  it.skipIf(!python)("the Python client works against it", async () => {
    // Async: the sidecar runs in this process and must keep answering while Python runs.
    const { code, output } = await new Promise<{ code: number | null; output: string }>((done) => {
      const p = spawn("python3", ["-m", "unittest", "discover", "-s", "tests", "-v"], {
        cwd: PYTHON_DIR,
        env: { ...process.env, OVERREACH_GUARD_URL: sidecar.url, PYTHONPATH: PYTHON_DIR },
      });
      let output = "";
      p.stdout.on("data", (d: Buffer) => (output += d.toString()));
      p.stderr.on("data", (d: Buffer) => (output += d.toString()));
      p.on("close", (code) => done({ code, output }));
    });
    expect(code, output).toBe(0);
    expect(output).toMatch(/Ran \d+ tests[\s\S]*\nOK/);
  });
});
