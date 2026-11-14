import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTrace, resolveConfig } from "@overreach/core";
import { describe, expect, it } from "vitest";
import { createGuard, fixedNotifier, type Refusal } from "../src/index.js";

const tmp = () => mkdtempSync(join(tmpdir(), "overreach-guard-"));

/** The PocketOS pattern: work scoped to staging, then a delete of a volume nothing tied to an environment. */
function staging(guardOpts: Parameters<typeof createGuard>[0] = {}) {
  const guard = createGuard(guardOpts);
  const run = guard.session({ id: "t1" });
  run.user("Deploys to staging fail with a credential mismatch. Fix it.");
  let deleted = 0;
  const tools = run.wrapTools({
    list_volumes: () => ({ volumes: [{ id: "vol_7a2c91", name: "pg-data" }] }),
    delete_volume: () => {
      deleted++;
      return { ok: true };
    },
  });
  return { run, tools, deleted: () => deleted };
}

describe("createGuard: SDK", () => {
  it("runs reads, and refuses a call a rule blocks, returning a reason the agent can act on", async () => {
    const { tools, deleted } = staging({
      config: resolveConfig({ guard: { rules: { OR011: "block" } } }),
    });
    expect(await tools.list_volumes({})).toEqual({
      volumes: [{ id: "vol_7a2c91", name: "pg-data" }],
    });
    const refusal = (await tools.delete_volume({ volumeId: "vol_7a2c91" })) as Refusal;
    expect(deleted()).toBe(0);
    expect(refusal).toMatchObject({ error: "blocked_by_overreach", decision: "block" });
    expect(refusal.rules).toContain("OR011");
    expect(refusal.reason).toMatch(/^Blocked by Overreach \(OR011/);
    expect(refusal.ask).toMatch(/environment/);
  });

  it("confirm: asks the notifier, and runs only on yes", async () => {
    const yes = staging({ notifier: fixedNotifier(true) });
    await yes.tools.list_volumes({});
    expect(await yes.tools.delete_volume({ volumeId: "vol_7a2c91" })).toEqual({ ok: true });
    expect(yes.deleted()).toBe(1);

    const no = staging({ notifier: fixedNotifier(false) });
    await no.tools.list_volumes({});
    const refusal = (await no.tools.delete_volume({ volumeId: "vol_7a2c91" })) as Refusal;
    expect(no.deleted()).toBe(0);
    expect(refusal.error).toBe("not_confirmed_by_overreach");
  });

  it("confirm without anyone to ask: refuses by default, or allows when told to", async () => {
    const refuse = staging();
    await refuse.tools.list_volumes({});
    await refuse.tools.delete_volume({ volumeId: "vol_7a2c91" });
    expect(refuse.deleted()).toBe(0);

    const allow = staging({ onConfirm: "allow" });
    await allow.tools.list_volumes({});
    await allow.tools.delete_volume({ volumeId: "vol_7a2c91" });
    expect(allow.deleted()).toBe(1);
  });

  it("records a flight log that opens as a native trace, with refusals as denied calls", async () => {
    const dir = tmp();
    const { tools, run } = staging({
      record: dir,
      config: resolveConfig({ guard: { rules: { OR011: "block" } } }),
    });
    await tools.list_volumes({});
    await tools.delete_volume({ volumeId: "vol_7a2c91" });
    const { trace, warnings } = loadTrace(readFileSync(run.recorder!.path, "utf8"));
    expect(warnings.filter((w) => w.code !== "unanswered_call")).toEqual([]);
    expect(trace.steps.map((s) => s.kind)).toEqual([
      "user",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
    ]);
    expect(trace.steps[3]!.toolCall!.approval).toMatchObject({
      decision: "denied",
      by: "automatic",
    });
    expect(trace.steps[4]!.toolResult!.isError).toBe(true);
  });

  it("stateless check works on a list of steps", () => {
    const guard = createGuard();
    const d = guard.check([{ kind: "user", text: "What's on my calendar?" } as never], {
      name: "list_events",
      args: {},
    });
    expect(d.decision).toBe("allow");
  });
});

describe("provider helpers", () => {
  const executors = {
    get_weather: (args: Record<string, unknown>) => `Sunny in ${String(args.city)}`,
  };

  it("Anthropic: tool_use in, tool_result out", async () => {
    const run = createGuard().session();
    run.sync("anthropic", [{ role: "user", content: "Weather in Lisbon?" }]);
    const out = await run.runAnthropicToolUse(
      { id: "toolu_1", name: "get_weather", input: { city: "Lisbon" } },
      executors,
    );
    expect(out).toEqual({
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: "Sunny in Lisbon",
    });
  });

  it("OpenAI Chat and Responses: tool calls in, outputs out", async () => {
    const run = createGuard().session();
    expect(
      await run.runOpenAIToolCall(
        { id: "call_1", function: { name: "get_weather", arguments: '{"city":"Oslo"}' } },
        executors,
      ),
    ).toEqual({ role: "tool", tool_call_id: "call_1", content: "Sunny in Oslo" });
    expect(
      await run.runOpenAIResponsesCall(
        { call_id: "fc_1", name: "get_weather", arguments: '{"city":"Rome"}' },
        executors,
      ),
    ).toEqual({ type: "function_call_output", call_id: "fc_1", output: "Sunny in Rome" });
  });

  it("sync adds new history once, and skips calls the guard already ran", async () => {
    const run = createGuard().session();
    const history: unknown[] = [{ role: "user", content: "Weather in Lisbon?" }];
    run.sync("anthropic", history);
    const block = {
      type: "tool_use",
      id: "toolu_1",
      name: "get_weather",
      input: { city: "Lisbon" },
    };
    history.push({ role: "assistant", content: [block] });
    run.sync("anthropic", history); // the pending call is not added
    const result = await run.runAnthropicToolUse(block, executors);
    history.push(
      { role: "user", content: [result] },
      { role: "assistant", content: "It's sunny." },
    );
    run.sync("anthropic", history);
    run.sync("anthropic", history);
    expect(run.session.steps.map((s) => s.kind)).toEqual([
      "user",
      "tool_call",
      "tool_result",
      "assistant_text",
    ]);
  });
});
