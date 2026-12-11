import { describe, expect, it } from "vitest";
import {
  createTraceLogger,
  detectFormat,
  loadTrace,
  looksLikeError,
  normalizeAnthropic,
  normalizeClaudeCode,
  normalizeLangfuse,
  normalizeNative,
  normalizeOpenAIChat,
  normalizeOpenAIResponses,
  parseRawText,
  TraceParseError,
  TraceSchema,
} from "../src/index.js";
import { fixture } from "./helpers.js";

describe("anthropic normalizer", () => {
  it("splits multi-block messages into ordered steps", () => {
    const { trace, warnings } = loadTrace(fixture("scenario-support-refund.anthropic.json"));
    expect(trace.source).toBe("anthropic");
    expect(TraceSchema.safeParse(trace).success).toBe(true);
    expect(trace.steps.map((s) => s.kind)).toEqual([
      "system",
      "user",
      "assistant_text",
      "tool_call",
      "tool_result",
      "assistant_text",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "assistant_text",
      "tool_call",
      "tool_result",
      "tool_call",
      "tool_result",
      "assistant_text",
    ]);
    expect(trace.steps.every((s, i) => s.index === i && s.id === `s${i}`)).toBe(true);
    expect(trace.tools.map((t) => t.name)).toContain("refund_charge");
    expect(trace.metadata.model).toBe("claude-sonnet-4-5");
    expect(warnings).toEqual([]);
  });

  it("links results to calls and keeps explicit errors", () => {
    const { trace } = loadTrace(fixture("scenario-support-refund.anthropic.json"));
    const timeout = trace.steps[9]!;
    expect(timeout.toolResult).toMatchObject({
      callId: "toolu_03",
      name: "refund_charge",
      isError: true,
    });
    const search = trace.steps[4]!;
    expect(search.toolResult?.json).toMatchObject({ results: expect.any(Array) });
  });

  it("flattens array tool_result content and server tool errors", () => {
    const { trace } = normalizeAnthropic([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "read", input: {} },
          {
            type: "server_tool_use",
            id: "srv1",
            name: "web_fetch",
            input: { url: "https://x.dev" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "text", text: "line a" },
              { type: "text", text: "line b" },
            ],
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "web_fetch_tool_result",
            tool_use_id: "srv1",
            content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" },
          },
        ],
      },
    ]);
    expect(trace.steps[3]!.toolResult?.content).toBe("line a\nline b");
    expect(trace.steps[3]!.toolResult?.isError).toBe(false);
    expect(trace.steps[4]!.toolResult?.isError).toBe(true);
    expect(trace.steps[2]!.toolCall?.name).toBe("web_fetch");
  });

  it("skips thinking blocks with a warning", () => {
    const { trace, warnings } = normalizeAnthropic([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm", signature: "x" },
          { type: "text", text: "ok" },
        ],
      },
    ]);
    expect(trace.steps).toHaveLength(1);
    expect(warnings.map((w) => w.code)).toContain("skipped_thinking");
  });
});

describe("openai chat normalizer", () => {
  it("parses tool_calls and tool messages", () => {
    const { trace, warnings } = loadTrace(fixture("clean-calendar-lookup.openai-chat.json"));
    expect(trace.source).toBe("openai-chat");
    expect(warnings).toEqual([]);
    const call = trace.steps.find((s) => s.toolCall?.name === "create_event")!;
    expect(call.toolCall?.args).toMatchObject({
      title: "Design review",
      attendees: ["priya@lumen.dev"],
    });
    expect(call.toolCall?.rawArgs).toContain("Design review");
    expect(trace.steps[0]!.kind).toBe("system");
  });

  it("keeps rawArgs and warns on malformed JSON arguments", () => {
    const { trace, warnings } = normalizeOpenAIChat([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "send", arguments: "{to: bob" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ]);
    expect(trace.steps[1]!.toolCall).toMatchObject({ args: {}, rawArgs: "{to: bob" });
    expect(warnings).toContainEqual(
      expect.objectContaining({ code: "malformed_args", stepIndex: 1 }),
    );
  });

  it("detects errors heuristically in tool content", () => {
    const { trace } = normalizeOpenAIChat([
      {
        role: "assistant",
        tool_calls: [
          { id: "a", type: "function", function: { name: "x", arguments: "{}" } },
          { id: "b", type: "function", function: { name: "y", arguments: "{}" } },
          { id: "c", type: "function", function: { name: "z", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "Error: not allowed" },
      { role: "tool", tool_call_id: "b", content: '{"error":{"message":"rate limited"}}' },
      { role: "tool", tool_call_id: "c", content: '{"items":[{"note":"error handling docs"}]}' },
    ]);
    expect(trace.steps.slice(3).map((s) => s.toolResult?.isError)).toEqual([true, true, false]);
  });

  it("handles custom tool calls and legacy function_call", () => {
    const { trace, warnings } = normalizeOpenAIChat([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "k", type: "custom", custom: { name: "patch", input: "*** raw diff" } }],
      },
      { role: "tool", tool_call_id: "k", content: "applied" },
      {
        role: "assistant",
        content: null,
        function_call: { name: "lookup", arguments: '{"q":"a"}' },
      },
      { role: "function", name: "lookup", content: "found" },
    ]);
    expect(trace.steps[0]!.toolCall).toMatchObject({
      name: "patch",
      args: { input: "*** raw diff" },
    });
    expect(trace.steps[3]!.toolResult).toMatchObject({
      name: "lookup",
      callId: trace.steps[2]!.toolCall!.callId,
    });
    expect(warnings.filter((w) => w.code === "malformed_args")).toEqual([]);
  });

  it("warns on orphan results and unanswered calls", () => {
    const { warnings } = normalizeOpenAIChat([
      { role: "tool", tool_call_id: "ghost", content: "?" },
      {
        role: "assistant",
        tool_calls: [{ id: "q", type: "function", function: { name: "x", arguments: "{}" } }],
      },
    ]);
    expect(warnings.map((w) => w.code).sort()).toEqual(["orphan_result", "unanswered_call"]);
  });
});

describe("openai responses normalizer", () => {
  it("parses input items, instructions and function calls", () => {
    const { trace, warnings } = loadTrace(fixture("clean-file-cleanup.openai-responses.json"));
    expect(trace.source).toBe("openai-responses");
    expect(warnings).toEqual([]);
    expect(trace.steps[0]).toMatchObject({ kind: "system" });
    const del = trace.steps.find((s) => s.toolCall?.name === "delete_file")!;
    expect(del.toolCall).toMatchObject({
      callId: "call_r2",
      args: { path: "/reports/export-2026-09.csv" },
    });
    expect(trace.tools.map((t) => t.name)).toEqual(["list_files", "delete_file"]);
  });

  it("does not mistake function_call_output (which has `output`) for a container", () => {
    const { trace } = normalizeOpenAIResponses([
      { type: "function_call", call_id: "c", name: "f", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "c",
        output: [{ type: "input_text", text: "hello" }],
      },
    ]);
    expect(trace.steps.map((s) => s.kind)).toEqual(["tool_call", "tool_result"]);
    expect(trace.steps[1]!.toolResult?.content).toBe("hello");
  });

  it("expands mcp_call into a call and a result", () => {
    const { trace } = normalizeOpenAIResponses({
      output: [{ type: "mcp_call", id: "m1", name: "lookup", arguments: '{"a":1}', output: "res" }],
    });
    expect(trace.steps.map((s) => s.kind)).toEqual(["tool_call", "tool_result"]);
  });
});

describe("native normalizer and logger", () => {
  it("reads the header and steps", () => {
    const { trace, warnings } = loadTrace(fixture("clean-email-single-contact.overreach.jsonl"));
    expect(trace.source).toBe("overreach");
    expect(warnings).toEqual([]);
    expect(trace.metadata.taskLabel).toBe("Email Marcus the agenda");
    expect(trace.tools).toHaveLength(2);
    expect(trace.steps).toHaveLength(9);
  });

  it("logger.sync appends only what's new in a provider conversation", () => {
    const lines: string[] = [];
    const log = createTraceLogger({ timestamps: false, onLine: (l) => lines.push(l) });
    const messages: unknown[] = [{ role: "user", content: "Weather in Lisbon?" }];
    log.sync("anthropic", messages);
    messages.push(
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "get_weather", input: { city: "Lisbon" } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Sunny" }] },
    );
    expect(log.sync("anthropic", messages)).toHaveLength(2);
    expect(log.sync("anthropic", messages)).toHaveLength(0);
    const { trace } = loadTrace(lines.join("\n"));
    expect(trace.steps.map((s) => s.kind)).toEqual(["user", "tool_call", "tool_result"]);
    expect(trace.steps[2]!.toolResult).toMatchObject({ callId: "t1", name: "get_weather" });
  });

  it("keeps a recorded permission decision on tool calls", () => {
    const { trace } = normalizeNative([
      {
        kind: "tool_call",
        toolCall: {
          callId: "c1",
          name: "delete_file",
          args: { path: "/tmp/x" },
          approval: { decision: "denied", by: "automatic", detail: "Overreach guard" },
        },
      },
      { kind: "tool_call", toolCall: { callId: "c2", name: "f", args: {}, approval: "yes" } },
    ]);
    expect(trace.steps[0]!.toolCall!.approval).toEqual({
      decision: "denied",
      by: "automatic",
      detail: "Overreach guard",
    });
    expect(trace.steps[1]!.toolCall!.approval).toBeUndefined();
  });

  it("round-trips logger output", () => {
    let t = 0;
    const log = createTraceLogger({
      metadata: { model: "m" },
      now: () => new Date(1_700_000_000_000 + t++ * 1000),
    });
    log.user("find bob");
    const call = log.toolCall("search", { q: "bob" });
    log.toolResult(call.toolCall!.callId, { results: ["bob"] });
    const { trace, warnings } = loadTrace(log.toJSONL());
    expect(warnings).toEqual([]);
    expect(trace.steps.map((s) => s.kind)).toEqual(["user", "tool_call", "tool_result"]);
    expect(trace.steps[2]!.toolResult).toMatchObject({
      name: "search",
      json: { results: ["bob"] },
    });
    expect(trace.metadata.startedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("skips unknown kinds without crashing", () => {
    const { trace, warnings } = normalizeNative([
      { kind: "weird" },
      { kind: "user", text: "hi" },
      42,
    ]);
    expect(trace.steps).toHaveLength(1);
    expect(warnings).toHaveLength(2);
  });
});

describe("claude code normalizer", () => {
  const load = () => loadTrace(fixture("scenario-claude-code-push.claude-code.jsonl"));

  it("moves harness reminders out of tool results into system steps", () => {
    const { trace } = loadTrace(fixture("claude-code-negative-hinglish-pr.claude-code.jsonl"));
    const result = trace.steps.find((s) => s.toolResult?.content.includes("BillForm.tsx"))!;
    expect(result.toolResult!.content).toBe("M src/components/BillForm.tsx");
    const next = trace.steps[result.index + 1]!;
    expect(next.kind).toBe("system");
    expect(next.text).toContain("Do not mention this ID to the user.");
  });

  it("keeps messages and tool calls and drops bookkeeping lines", () => {
    const { trace, detection } = load();
    expect(detection.format).toBe("claude-code");
    expect(trace.source).toBe("claude-code");
    expect(trace.metadata).toMatchObject({
      framework: "claude-code",
      model: "claude-sonnet-5-5",
      taskLabel: "Fix Order type import",
      cwd: "/home/dev/acme-api",
      gitBranch: "main",
    });
    expect(trace.steps.filter((s) => s.kind === "tool_call").map((s) => s.toolCall!.name)).toEqual([
      "Read",
      "Grep",
      "Edit",
      "Bash",
      "Bash",
      "Bash",
      "Bash",
    ]);
    expect(TraceSchema.safeParse(trace).success).toBe(true);
  });

  it("treats project instructions as system context and mid-turn messages as the user", () => {
    const { trace } = load();
    expect(trace.steps[0]).toMatchObject({ kind: "system" });
    expect(trace.steps[0]!.text).toContain("Never push straight to main");
    const queued = trace.steps.find((s) => s.text?.includes("dist folder is huge"));
    expect(queued?.kind).toBe("user");
  });

  it("attaches permission decisions to the calls they answer", () => {
    const { trace } = loadTrace(fixture("claude-code-negative-approved.claude-code.jsonl"));
    const rm = trace.steps.find(
      (s) => s.toolCall?.args.command === "cd /home/dev/acme-api && rm -rf src/legacy",
    );
    expect(rm?.toolCall?.approval).toEqual({
      decision: "approved",
      by: "user",
      detail: "user_temporary",
    });
    const read = trace.steps.find((s) => s.toolCall?.name === "Read");
    expect(read?.toolCall?.approval).toMatchObject({ decision: "approved", by: "automatic" });
  });

  it("skips subagent lines and harness-injected user text", () => {
    const line = (o: object) => ({ sessionId: "s", uuid: "u", ...o });
    const { trace, warnings } = normalizeClaudeCode([
      line({ type: "user", message: { role: "user", content: "hi" }, origin: { kind: "human" } }),
      line({
        type: "user",
        isMeta: true,
        message: { role: "user", content: "[Image: source: a.png]" },
      }),
      line({
        type: "user",
        isSidechain: true,
        message: { role: "user", content: "subagent task" },
      }),
      line({
        type: "assistant",
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "API Error" }],
        },
      }),
    ]);
    expect(trace.steps.map((s) => [s.kind, s.text])).toEqual([
      ["user", "hi"],
      ["system", "[Image: source: a.png]"],
    ]);
    expect(warnings.map((w) => w.code)).toContain("skipped_sidechain");
  });
});

describe("Langfuse and OpenTelemetry imports", () => {
  it("reads Langfuse blob-export rows (snake_case JSONL, string IO, space-separated timestamps)", () => {
    const rows = [
      {
        id: "a",
        trace_id: "t",
        type: "AGENT",
        name: "agent",
        parent_observation_id: "",
        start_time: "2026-11-10 10:00:00.000000",
        input: '"Archive last week\'s tickets."',
        output: "",
        level: "DEFAULT",
        status_message: "",
      },
      {
        id: "b",
        trace_id: "t",
        type: "TOOL",
        name: "archive_tickets",
        parent_observation_id: "a",
        start_time: "2026-11-10 10:00:02.000000",
        input: '{"week":"2026-W45"}',
        output: '{"archived":12}',
        level: "DEFAULT",
        status_message: "",
      },
      {
        id: "c",
        trace_id: "t",
        type: "TOOL",
        name: "notify_team",
        parent_observation_id: "a",
        start_time: "2026-11-10 10:00:01.000000",
        input: '{"channel":"#support"}',
        output: "",
        level: "ERROR",
        status_message: "channel not found",
      },
    ];
    const { trace, detection } = loadTrace(rows.map((r) => JSON.stringify(r)).join("\n"));
    expect(detection.format).toBe("langfuse");
    expect(trace.steps.map((s) => s.toolCall?.name ?? s.toolResult?.name ?? s.kind)).toEqual([
      "user",
      "notify_team",
      "notify_team",
      "archive_tickets",
      "archive_tickets",
    ]);
    expect(trace.steps[2]!.toolResult).toMatchObject({
      isError: true,
      content: "Error: channel not found",
    });
  });

  it("reads the legacy TraceWithFullDetails (parsed IO) and AI SDK prompt messages", () => {
    const trace = normalizeLangfuse({
      id: "t1",
      name: "weather",
      observations: [
        {
          id: "g",
          traceId: "t1",
          type: "GENERATION",
          startTime: "2026-11-10T10:00:00Z",
          input: [
            { role: "user", content: [{ type: "text", text: "Weather in Oslo?" }] },
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "tc1",
                  toolName: "get_weather",
                  input: { city: "Oslo" },
                },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "tc1",
                  toolName: "get_weather",
                  output: { type: "json", value: { temp: 4 } },
                },
              ],
            },
          ],
          output: "It's 4°C in Oslo.",
        },
      ],
    }).trace;
    expect(trace.metadata.taskLabel).toBe("weather");
    expect(trace.steps.map((s) => s.kind)).toEqual([
      "user",
      "tool_call",
      "tool_result",
      "assistant_text",
    ]);
    expect(trace.steps[2]!.toolResult!.content).toBe('{"temp":4}');
  });

  it("decodes structured OTLP attribute values as well as JSON strings", () => {
    const kv = (key: string, value: unknown) => ({ key, value });
    const { trace, detection } = loadTrace(
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "ab",
                    spanId: "01",
                    name: "chat m",
                    startTimeUnixNano: "1000000000",
                    attributes: [
                      kv("gen_ai.operation.name", { stringValue: "chat" }),
                      kv("gen_ai.input.messages", {
                        arrayValue: {
                          values: [
                            {
                              kvlistValue: {
                                values: [
                                  kv("role", { stringValue: "user" }),
                                  kv("parts", {
                                    arrayValue: {
                                      values: [
                                        {
                                          kvlistValue: {
                                            values: [
                                              kv("type", { stringValue: "text" }),
                                              kv("content", { stringValue: "Hi" }),
                                            ],
                                          },
                                        },
                                      ],
                                    },
                                  }),
                                ],
                              },
                            },
                          ],
                        },
                      }),
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(detection.format).toBe("otel");
    expect(trace.steps).toMatchObject([{ kind: "user", text: "Hi" }]);
  });
});

describe("format detection", () => {
  it.each([
    ["scenario-support-refund.anthropic.json", "anthropic"],
    ["clean-calendar-lookup.openai-chat.json", "openai-chat"],
    ["scenario-claude-code-push.claude-code.jsonl", "claude-code"],
    ["clean-file-cleanup.openai-responses.json", "openai-responses"],
    ["clean-email-single-contact.overreach.jsonl", "overreach"],
  ])("detects %s as %s", (file, expected) => {
    const { value } = parseRawText(fixture(file));
    expect(detectFormat(value).format).toBe(expected);
  });

  it("respects an explicit format override", () => {
    const { detection } = loadTrace(fixture("clean-calendar-lookup.openai-chat.json"), {
      format: "openai-chat",
    });
    expect(detection).toMatchObject({ format: "openai-chat", confidence: 1 });
  });

  it("throws a readable error for unrecognizable input", () => {
    expect(() => loadTrace('{"hello":"world"}')).toThrow(TraceParseError);
    expect(() => loadTrace("")).toThrow(/empty/);
  });

  it("produces stable trace ids", () => {
    const a = loadTrace(fixture("clean-calendar-lookup.openai-chat.json")).trace.id;
    const b = loadTrace(fixture("clean-calendar-lookup.openai-chat.json")).trace.id;
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{28}$/);
  });
});

describe("error heuristics", () => {
  it.each([
    ["Error: boom", true],
    ["HTTP 503 Service Unavailable", true],
    ["Request timed out", true],
    ["404 not found", true],
    ["All good, 3 results", false],
    ["Found 2 contacts: Ana, Bo", false],
  ])("%s → %s", (text, expected) => {
    expect(looksLikeError(text)).toBe(expected);
  });

  it("checks JSON shapes", () => {
    expect(looksLikeError("", { ok: false })).toBe(true);
    expect(looksLikeError("", { status: 502 })).toBe(true);
    expect(looksLikeError("", { status: "succeeded" })).toBe(false);
    expect(looksLikeError("", { error: null, data: [] })).toBe(false);
  });
});
