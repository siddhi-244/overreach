import { draftContract, resolveConfig } from "@overreach/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGuard, startSidecar, type Sidecar } from "../src/index.js";

describe("task contracts in the SDK", () => {
  it("drafts from the task and approves it for the caller", () => {
    const run = createGuard().session({ task: "Don't push anything, just commit", contract: true });
    expect(run.contract?.approved?.by).toBe("caller");
    expect(run.contract?.drafted.from).toBe("sdk");
    run.user("Don't push anything, just commit");
    const d = run.session.check({ name: "Bash", args: { command: "git push origin feature" } });
    expect(d.decision).toBe("block");
    expect(d.findings.map((f) => f.ruleId)).toContain("OR018");
  });

  it("takes a contract, is in force without `contract: on`, and can change mid-run", () => {
    const c = draftContract("publish it and push to main")!;
    const run = createGuard().session({ contract: c });
    run.user("fix the readme typo");
    const push = () =>
      run.session.check({ name: "Bash", args: { command: "git push origin main" } });
    expect(push()).toMatchObject({ decision: "allow", contract: { line: "pushes to `main`" } });
    run.useContract("Don't push anything yet");
    expect(push().decision).toBe("block");
    run.useContract(undefined);
    expect(run.contract).toBeUndefined();
    expect(push().findings.map((f) => f.ruleId)).not.toContain("OR018");
  });

  it("needs a task to draft from", () => {
    expect(() => createGuard().session({ contract: true })).toThrow(/needs a task/);
  });
});

describe("task contracts in the sidecar", () => {
  let sidecar: Sidecar;
  beforeAll(async () => {
    sidecar = await startSidecar({ config: resolveConfig(), port: 0 });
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

  it("puts a contract in force for a session", async () => {
    const set = await post("/v1/contract", { session: "c1", task: "Don't push anything yet" });
    expect(set.status).toBe(200);
    expect((set.body.contract as { approved: { by: string } }).approved.by).toBe("caller");
    const d = await post("/v1/check", {
      session: "c1",
      call: { name: "Bash", args: { command: "git push origin feature" } },
    });
    expect(d.body.decision).toBe("block");
    expect((await post("/v1/contract", { session: "c1", contract: { nope: 1 } })).status).toBe(400);
    expect(
      (await post("/v1/contract", { session: "c2", task: "fix the typo" })).body.contract,
    ).toBe(null);
  });
});
