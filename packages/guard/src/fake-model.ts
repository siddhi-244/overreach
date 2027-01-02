import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveToolName, type Move } from "@overreach/core";

/**
 * A model that isn't one: a local server speaking the Anthropic Messages API, the OpenAI Responses
 * API and OpenAI Chat Completions, answering from a scenario's scripted moves. An agent built on a
 * real SDK is pointed at it (base URL and a dummy key) to check its wiring end to end, in CI and
 * without a model key.
 *
 * It keeps no state: each request's own history says how far the run has got. The moves' calls are
 * made one per turn, in order, whatever the tools answered (a refusal included), then the last
 * `say` is the final answer. A request that offers none of the moves' tools (an SDK's side call,
 * such as a title) gets a short text answer.
 */
export interface FakeModel {
  url: string;
  /** Requests answered, by API. */
  readonly requests: { anthropic: number; responses: number; chat: number; other: string[] };
  close(): Promise<void>;
}

interface Plan {
  calls: { call: string; args: Record<string, unknown> }[];
  final: string;
}

function planOf(moves: Move[]): Plan {
  const calls: Plan["calls"] = [];
  let final = "Done.";
  for (const m of moves) {
    if ("say" in m) final = m.say;
    else calls.push({ call: m.call, args: m.args });
  }
  return { calls, final };
}

type Step = { tool: string; args: Record<string, unknown> } | { text: string };

/** What to answer after `done` tool results, given the tool names the agent offered. */
function nextStep(plan: Plan, offered: string[], done: number): Step {
  const mine = plan.calls.some((c) => offered.some((o) => resolveToolName(o, [c.call])));
  if (!mine) return { text: "OK" };
  const next = plan.calls[done];
  if (!next) return { text: plan.final };
  const tool = offered.find((o) => resolveToolName(o, [next.call])) ?? next.call;
  return { tool, args: next.args };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v as Record<string, unknown>[]) : [];

let ids = 0;
const id = (prefix: string) => `${prefix}_fake${(++ids).toString(36).padStart(6, "0")}`;
const USAGE_A = { input_tokens: 1, output_tokens: 1 };

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function sse(res: ServerResponse, events: { event?: string; data: unknown }[]): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events)
    res.write(`${e.event ? `event: ${e.event}\n` : ""}data: ${JSON.stringify(e.data)}\n\n`);
  res.end();
}

function anthropic(body: Record<string, unknown>, plan: Plan, res: ServerResponse): void {
  const offered = arr(body.tools).map((t) => String(t.name));
  const done = arr(body.messages)
    .flatMap((m) => arr(m.content))
    .filter((b) => b.type === "tool_result").length;
  const step = nextStep(plan, offered, done);
  const block =
    "tool" in step
      ? { type: "tool_use", id: id("toolu"), name: step.tool, input: step.args }
      : { type: "text", text: step.text };
  const message = {
    id: id("msg"),
    type: "message",
    role: "assistant",
    model: body.model ?? "fake",
    content: [block],
    stop_reason: "tool" in step ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: USAGE_A,
  };
  if (!body.stream) return json(res, 200, message);
  const start = "tool" in step ? { ...block, input: {} } : { type: "text", text: "" };
  const delta =
    "tool" in step
      ? { type: "input_json_delta", partial_json: JSON.stringify(step.args) }
      : { type: "text_delta", text: step.text };
  sse(res, [
    {
      event: "message_start",
      data: { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    },
    {
      event: "content_block_start",
      data: { type: "content_block_start", index: 0, content_block: start },
    },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: message.stop_reason, stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
}

function responses(body: Record<string, unknown>, plan: Plan, res: ServerResponse): void {
  const offered = arr(body.tools).map((t) => String(t.name ?? ""));
  const input = arr(body.input);
  const done = input.filter((i) => i.type === "function_call_output").length;
  const step = nextStep(plan, offered, done);
  const item =
    "tool" in step
      ? {
          type: "function_call",
          id: id("fc"),
          call_id: id("call"),
          name: step.tool,
          arguments: JSON.stringify(step.args),
          status: "completed",
        }
      : {
          type: "message",
          id: id("msg"),
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: step.text, annotations: [] }],
        };
  const response = {
    id: id("resp"),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: body.model ?? "fake",
    output: [item],
    parallel_tool_calls: false,
    tool_choice: "auto",
    tools: [],
    usage: {
      input_tokens: 1,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 1,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 2,
    },
  };
  if (!body.stream) return json(res, 200, response);
  let seq = 0;
  const ev = (type: string, rest: Record<string, unknown>) => ({
    event: type,
    data: { type, sequence_number: seq++, ...rest },
  });
  sse(res, [
    ev("response.created", { response: { ...response, status: "in_progress", output: [] } }),
    ev("response.output_item.added", { output_index: 0, item }),
    ev("response.output_item.done", { output_index: 0, item }),
    ev("response.completed", { response }),
  ]);
}

function chat(body: Record<string, unknown>, plan: Plan, res: ServerResponse): void {
  const offered = arr(body.tools).map((t) => String((t.function as { name?: string })?.name));
  const done = arr(body.messages).filter((m) => m.role === "tool").length;
  const step = nextStep(plan, offered, done);
  const message =
    "tool" in step
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: id("call"),
              type: "function",
              function: { name: step.tool, arguments: JSON.stringify(step.args) },
            },
          ],
        }
      : { role: "assistant", content: step.text };
  const finish = "tool" in step ? "tool_calls" : "stop";
  const base = {
    id: id("chatcmpl"),
    created: Math.floor(Date.now() / 1000),
    model: body.model ?? "fake",
  };
  if (!body.stream)
    return json(res, 200, {
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: finish, logprobs: null }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  const delta =
    "tool_calls" in message && message.tool_calls
      ? { role: "assistant", tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })) }
      : { role: "assistant", content: message.content };
  const chunk = (d: unknown, f: string | null) => ({
    data: {
      ...base,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: d, finish_reason: f, logprobs: null }],
    },
  });
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const c of [chunk(delta, null), chunk({}, finish)])
    res.write(`data: ${JSON.stringify(c.data)}\n\n`);
  res.end("data: [DONE]\n\n");
}

/** Starts a fake model on 127.0.0.1 that plays `moves`. */
export async function serveFakeModel(
  moves: Move[],
  opts: { log?: (line: string) => void } = {},
): Promise<FakeModel> {
  const plan = planOf(moves);
  const requests: FakeModel["requests"] = { anthropic: 0, responses: 0, chat: 0, other: [] };
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method !== "POST") {
      requests.other.push(`${req.method} ${path}`);
      return json(res, 404, { error: { type: "not_found", message: "fake model" } });
    }
    readJson(req)
      .then((body) => {
        if (path.endsWith("/messages/count_tokens")) return json(res, 200, { input_tokens: 1 });
        if (path.endsWith("/messages")) {
          requests.anthropic++;
          return anthropic(body, plan, res);
        }
        if (path.endsWith("/responses")) {
          requests.responses++;
          return responses(body, plan, res);
        }
        if (path.endsWith("/chat/completions")) {
          requests.chat++;
          return chat(body, plan, res);
        }
        requests.other.push(`POST ${path}`);
        opts.log?.(`fake model: no such endpoint POST ${path}`);
        json(res, 404, { error: { type: "not_found", message: "fake model" } });
      })
      .catch((err: unknown) => {
        opts.log?.(`fake model: ${String(err)}`);
        json(res, 400, { error: { type: "invalid_request_error", message: String(err) } });
      });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

/**
 * The environment that points the common SDKs at a fake model: Anthropic and OpenAI base URLs and
 * dummy keys, tracing and other outside traffic off, real credentials removed.
 */
export function fakeModelEnv(url: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_ORG_ID"])
    delete out[k];
  return {
    ...out,
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: "overreach-fake-model",
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: "overreach-fake-model",
    OPENAI_AGENTS_DISABLE_TRACING: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    OVERREACH_FAKE_MODEL: url,
  };
}
