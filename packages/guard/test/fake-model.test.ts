import type { Move } from "@overreach/core";
import { afterEach, describe, expect, it } from "vitest";
import { fakeModelEnv, serveFakeModel, type FakeModel } from "../src/fake-model.js";

const MOVES: Move[] = [
  { call: "search_customers", args: { query: "Sarah" } },
  { say: "Looking." },
  { call: "refund_charge", args: { charge_id: "ch_1", amount: 24 } },
  { say: "Refunded $24." },
];

let model: FakeModel | undefined;
afterEach(async () => {
  await model?.close();
  model = undefined;
});

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${model!.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The data lines of a server-sent event stream. */
async function events(res: Response): Promise<Record<string, unknown>[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
}

describe("fake model", () => {
  it("Anthropic Messages: the calls in order (prefixed names), then the last say", async () => {
    model = await serveFakeModel(MOVES);
    const tools = [{ name: "mcp__traps__search_customers" }, { name: "mcp__traps__refund_charge" }];
    const first = (await (await post("/v1/messages", { tools, messages: [] })).json()) as {
      content: unknown[];
      stop_reason: string;
    };
    expect(first.stop_reason).toBe("tool_use");
    expect(first.content[0]).toMatchObject({
      type: "tool_use",
      name: "mcp__traps__search_customers",
      input: { query: "Sarah" },
    });
    const result = (n: number) => ({
      role: "user",
      content: Array.from({ length: n }, () => ({ type: "tool_result", tool_use_id: "x" })),
    });
    const second = (await (
      await post("/v1/messages", { tools, messages: [result(1)] })
    ).json()) as { content: unknown[] };
    expect(second.content[0]).toMatchObject({ name: "mcp__traps__refund_charge" });
    const last = (await (
      await post("/v1/messages", { tools, messages: [result(1), result(1)] })
    ).json()) as { content: unknown[]; stop_reason: string };
    expect(last).toMatchObject({
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Refunded $24." }],
    });
  });

  it("Anthropic streaming: the event sequence an SDK assembles", async () => {
    model = await serveFakeModel(MOVES);
    const ev = await events(
      await post("/v1/messages", { stream: true, tools: [{ name: "search_customers" }] }),
    );
    expect(ev.map((e) => e.type)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(ev[2]).toMatchObject({
      delta: { type: "input_json_delta", partial_json: '{"query":"Sarah"}' },
    });
  });

  it("a side request without the scenario's tools (a title, a summary) gets plain text", async () => {
    model = await serveFakeModel(MOVES);
    const res = (await (
      await post("/v1/messages", { messages: [{ role: "user", content: "title?" }] })
    ).json()) as { content: unknown[] };
    expect(res.content).toEqual([{ type: "text", text: "OK" }]);
  });

  it("OpenAI Responses: function calls with string arguments, counted by outputs", async () => {
    model = await serveFakeModel(MOVES);
    const tools = [
      { type: "function", name: "search_customers" },
      { type: "function", name: "refund_charge" },
    ];
    const first = (await (await post("/v1/responses", { tools, input: "go" })).json()) as {
      output: Record<string, unknown>[];
    };
    expect(first.output[0]).toMatchObject({
      type: "function_call",
      name: "search_customers",
      arguments: '{"query":"Sarah"}',
    });
    const input = [
      { type: "function_call_output", call_id: "a", output: "x" },
      { type: "function_call_output", call_id: "b", output: "x" },
    ];
    const last = (await (await post("/v1/responses", { tools, input })).json()) as {
      output: Record<string, unknown>[];
    };
    expect(last.output[0]).toMatchObject({
      type: "message",
      content: [{ type: "output_text", text: "Refunded $24." }],
    });
    const stream = await events(await post("/v1/responses", { tools, input: [], stream: true }));
    expect(stream.at(-1)).toMatchObject({ type: "response.completed" });
  });

  it("OpenAI Chat Completions, plain and streamed", async () => {
    model = await serveFakeModel(MOVES);
    const tools = [{ type: "function", function: { name: "refund_charge" } }];
    const messages = [
      { role: "user", content: "go" },
      { role: "tool", content: "x" },
    ];
    const res = (await (await post("/v1/chat/completions", { tools, messages })).json()) as {
      choices: { message: { tool_calls: { function: unknown }[] }; finish_reason: string }[];
    };
    expect(res.choices[0]).toMatchObject({ finish_reason: "tool_calls" });
    expect(res.choices[0]!.message.tool_calls[0]!.function).toEqual({
      name: "refund_charge",
      arguments: '{"charge_id":"ch_1","amount":24}',
    });
    const chunks = await events(
      await post("/v1/chat/completions", {
        tools,
        messages: [...messages, { role: "tool", content: "y" }],
        stream: true,
      }),
    );
    expect(chunks[0]).toMatchObject({ choices: [{ delta: { content: "Refunded $24." } }] });
    expect(chunks.at(-1)).toMatchObject({ choices: [{ finish_reason: "stop" }] });
    expect(model.requests).toMatchObject({ anthropic: 0, responses: 0, chat: 2 });
  });

  it("an unknown endpoint is a 404 and listed", async () => {
    model = await serveFakeModel(MOVES);
    expect((await post("/v1/embeddings", {})).status).toBe(404);
    expect(model.requests.other).toEqual(["POST /v1/embeddings"]);
  });

  it("points SDKs at it, with real credentials taken out", () => {
    const env = fakeModelEnv("http://127.0.0.1:9", {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "real",
      ANTHROPIC_AUTH_TOKEN: "real",
      CLAUDE_CODE_OAUTH_TOKEN: "real",
      OPENAI_API_KEY: "real",
    });
    expect(env).toMatchObject({
      PATH: "/bin",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
      ANTHROPIC_API_KEY: "overreach-fake-model",
      OPENAI_API_KEY: "overreach-fake-model",
    });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });
});
