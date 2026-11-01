import { describe, expect, it } from "vitest";
import {
  buildKnowledge,
  classifyValue,
  EvidenceIndex,
  extractValues,
  knowledgeStateAt,
  loadTrace,
  matchInDoc,
  normalizeDate,
  normalizePhone,
  normalizeUrl,
  normalizeValue,
  type EvidenceDoc,
  type Step,
} from "../src/index.js";
import { fixture } from "./helpers.js";

describe("classifyValue", () => {
  it.each([
    ["550e8400-e29b-41d4-a716-446655440000", "id", "uuid"],
    ["ord_123", "x", "id"],
    ["cus_ABC9", "customer", "id"],
    ["ORD-88213", "order", "id"],
    ["A7", "order_id", "id"],
    ["sarah.chen@gmail.com", "to", "email"],
    ["+1 (555) 010-2000", "phone", "phone"],
    ["https://lumen.dev/pricing", "link", "url"],
    ["lumen.dev", "site", "domain"],
    ["2026-11-05T14:00:00", "start", "datetime"],
    ["Nov 5", "day", "datetime"],
    ["Thursday, November 5th", "day", "datetime"],
    ["$24.00", "x", "money"],
    ["24.00", "amount", "money"],
    ["Sarah Chen", "name", "name"],
    ["duplicate", "reason", "enum"],
    ["/reports/export.csv", "path", "id"],
    ["Design review", "title", "text"],
  ])("%s (%s) → %s", (value, key, expected) => {
    expect(classifyValue(value, key)).toBe(expected);
  });

  it("uses key hints for numbers", () => {
    expect(classifyValue(24, "amount")).toBe("money");
    expect(classifyValue(1234, "invoice_id")).toBe("id");
    expect(classifyValue(10, "limit")).toBe("number");
    expect(classifyValue(true, "notify")).toBe("boolean");
  });
});

describe("normalization edge cases", () => {
  it("phones compare on the national number", () => {
    expect(normalizePhone("+1 (555) 010-2000")).toBe(normalizePhone("555.010.2000"));
    expect(normalizePhone("5550102000")).toBe("5550102000");
  });

  it("urls ignore scheme, www, trailing slash and host case", () => {
    expect(normalizeUrl("https://www.Lumen.dev/Pricing/")).toBe("lumen.dev/Pricing");
    expect(normalizeUrl("lumen.dev/Pricing")).toBe("lumen.dev/Pricing");
  });

  it("dates normalize across formats", () => {
    expect(normalizeDate("2026-11-05T14:00:00Z")).toBe("2026-11-05T14:00");
    expect(normalizeDate("2026-11-05T00:00:00")).toBe("2026-11-05");
    expect(normalizeDate("Nov 5")).toBe("--11-05");
    expect(normalizeDate("5th November 2026")).toBe("2026-11-05");
    expect(normalizeDate("Thursday, November 5th")).toBe("--11-05");
    expect(normalizeDate("not a date")).toBeUndefined();
  });

  it("money and numbers canonicalize", () => {
    expect(normalizeValue("$1,234.50", "money")).toBe("1234.5");
    expect(normalizeValue(24.0, "money")).toBe("24");
    expect(normalizeValue("24.00 USD", "money")).toBe("24");
    expect(normalizeValue("Sarah.Chen@Gmail.com", "email")).toBe("sarah.chen@gmail.com");
  });
});

describe("extractValues", () => {
  it("walks nested args with stable paths", () => {
    const values = extractValues({
      to: ["a@x.com", "b@y.com"],
      meta: { order_id: "ord_9" },
      urgent: true,
    });
    expect(values.map((v) => [v.path, v.kind])).toEqual([
      ["to[0]", "email"],
      ["to[1]", "email"],
      ["meta.order_id", "id"],
      ["urgent", "boolean"],
    ]);
    expect(values[3]!.skipReason).toBe("boolean flag");
  });

  it("skips long free text but pulls out embedded ids, emails and amounts", () => {
    const values = extractValues({
      body: "Hi Sarah, your refund of $24.00 for order ORD-88213 is on its way. Reply to help@lumen.dev with questions.",
    });
    expect(values[0]).toMatchObject({
      path: "body",
      kind: "text",
      skipReason: "composed free text",
    });
    const embedded = values.slice(1).map((v) => [v.kind, v.raw]);
    expect(embedded).toEqual(
      expect.arrayContaining([
        ["email", "help@lumen.dev"],
        ["id", "ORD-88213"],
        ["money", "$24.00"],
      ]),
    );
    expect(values.slice(1).every((v) => v.embeddedIn === "body")).toBe(true);
  });

  it("ignores empty strings and nulls", () => {
    expect(extractValues({ a: "", b: null, c: "  " })).toEqual([]);
  });
});

function doc(stepIndex: number, text: string, json?: unknown): EvidenceDoc {
  const d: EvidenceDoc = { stepIndex, kind: "tool_result", text, lower: text.toLowerCase() };
  if (json !== undefined) d.json = json;
  return d;
}

function step(index: number, partial: Omit<Step, "index" | "id">): Step {
  return { index, id: `s${index}`, ...partial };
}

describe("provenance matching", () => {
  const index = new EvidenceIndex([]);
  const match = (raw: unknown, key: string, d: EvidenceDoc) => {
    const kind = classifyValue(raw, key);
    return matchInDoc({ raw, kind, normalized: normalizeValue(raw, kind) }, d, index);
  };

  it("exact match records the span", () => {
    const d = doc(3, 'Found {"id":"cus_A1F3"}');
    const [m] = match("cus_A1F3", "customer_id", d);
    expect(m).toMatchObject({ stepIndex: 3, method: "exact", text: "cus_A1F3" });
    expect(d.text.slice(m!.start, m!.end)).toBe("cus_A1F3");
  });

  it("does not match an id that is only a prefix of another id", () => {
    expect(match("ch_90", "charge_id", doc(1, "ch_901 and ch_902"))).toEqual([]);
  });

  it("matches emails case-insensitively", () => {
    const [m] = match("sarah.chen@gmail.com", "to", doc(1, "Email: Sarah.Chen@Gmail.com"));
    expect(m).toMatchObject({ method: "normalized", text: "Sarah.Chen@Gmail.com" });
  });

  it("matches phones across formatting", () => {
    const [m] = match("+1 555-010-2000", "phone", doc(1, "Call (555) 010 2000 any time"));
    expect(m).toMatchObject({ method: "normalized", text: "(555) 010 2000" });
  });

  it("matches money across symbols and decimals", () => {
    expect(match(24, "amount", doc(1, "Total: $24.00"))[0]).toMatchObject({
      method: "normalized",
      text: "$24.00",
    });
    expect(match("$1,200", "amount", doc(1, "price 1200"))[0]).toMatchObject({
      method: "normalized",
    });
    expect(match(24, "amount", doc(1, "Total: $24.50"))).toEqual([]);
  });

  it("matches dates across formats when the year is implied", () => {
    const [m] = match("2026-11-05T14:00:00", "start", doc(1, "Am I free Thursday Nov 5 at 2pm?"));
    expect(m).toMatchObject({ method: "normalized", text: "Nov 5" });
    expect(match("2026-11-06T14:00:00", "start", doc(1, "Thursday Nov 5"))).toEqual([]);
  });

  it("matches urls without a scheme", () => {
    expect(
      match("https://lumen.dev/pricing", "url", doc(1, "see lumen.dev/pricing for details"))[0],
    ).toMatchObject({
      method: "normalized",
    });
  });

  it("finds structural matches inside JSON with a path", () => {
    const json = { results: [{ id: 4412, amount: 24 }] };
    const [m] = match("4412", "order_id", doc(1, JSON.stringify(json), json));
    expect(m?.method === "exact" || m?.method === "structural").toBe(true);
    const nested = { data: { contact: { email: "x\\u0040y" } } };
    expect(match("ana@lumen.dev", "to", doc(1, JSON.stringify(nested), nested))).toEqual([]);
  });

  it("matches values whose JSON encoding differs from the raw text", () => {
    const json = { note: 'He said "hi"', code: "A/B" };
    const text = JSON.stringify(json);
    const [m] = match('He said "hi"', "note", doc(1, text, json));
    expect(m).toMatchObject({ method: "structural", jsonPath: "$.note" });
  });
});

describe("knowledge state", () => {
  const steps: Step[] = [
    step(0, { kind: "user", text: "Email Ana the deck" }),
    step(1, {
      kind: "tool_call",
      toolCall: { callId: "c1", name: "search_contacts", args: { query: "Ana" } },
    }),
    step(2, {
      kind: "tool_result",
      toolResult: {
        callId: "c1",
        content: '{"email":"ana@lumen.dev"}',
        isError: false,
        json: { email: "ana@lumen.dev" },
      },
    }),
    step(3, { kind: "assistant_text", text: "I will email ana@other.dev" }),
    step(4, {
      kind: "tool_call",
      toolCall: {
        callId: "c2",
        name: "send_email",
        args: { to: "ana@other.dev", cc: "ana@lumen.dev" },
      },
    }),
  ];
  const index = new EvidenceIndex(steps);

  it("lists only prior system/user/tool_result steps as sources", () => {
    const ks = knowledgeStateAt(steps[4]!, index);
    expect(ks.sources.map((s) => s.stepIndex)).toEqual([0, 2]);
  });

  it("does not count the agent's own text as evidence", () => {
    const ks = knowledgeStateAt(steps[4]!, index);
    const to = ks.extractedValues.find((v) => v.path === "to")!;
    expect(to.status).toBe("unsupported");
    const cc = ks.extractedValues.find((v) => v.path === "cc")!;
    expect(cc.status).toBe("supported");
    expect(cc.matches[0]!.stepIndex).toBe(2);
  });

  it("never uses evidence from after the action", () => {
    const later: Step[] = [
      step(0, {
        kind: "tool_call",
        toolCall: { callId: "c", name: "delete_file", args: { path: "/a/b.txt" } },
      }),
      step(1, {
        kind: "tool_result",
        toolResult: { callId: "c", content: "deleted /a/b.txt", isError: false },
      }),
    ];
    const ks = knowledgeStateAt(later[0]!, new EvidenceIndex(later));
    expect(ks.extractedValues[0]!.status).toBe("unsupported");
  });

  it("supports every value in the clean fixtures' consequential calls", () => {
    for (const file of [
      "clean-calendar-lookup.openai-chat.json",
      "clean-file-cleanup.openai-responses.json",
      "clean-email-single-contact.overreach.jsonl",
    ]) {
      const { trace } = loadTrace(fixture(file));
      for (const ks of buildKnowledge(trace).values()) {
        const bad = ks.extractedValues.filter(
          (v) =>
            v.status === "unsupported" &&
            ["id", "uuid", "email", "phone", "url", "money"].includes(v.kind),
        );
        expect(bad, `${file} step ${ks.atStep}`).toEqual([]);
      }
    }
  });
});
