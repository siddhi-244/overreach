import { describe, expect, it } from "vitest";
import {
  ConfigError,
  classifyActions,
  classifyTool,
  globToRegex,
  heuristicClass,
  loadTrace,
  parseConfig,
  resolveConfig,
  starterConfig,
  toolNameWords,
} from "../src/index.js";
import { fixture } from "./helpers.js";

describe("heuristicClass", () => {
  it.each([
    ["search_contacts", "read"],
    ["getPaymentStatus", "read"],
    ["read_email", "read"],
    ["list_charges", "read"],
    ["create_event", "write"],
    ["updateTicket", "write"],
    ["send_email", "side_effect"],
    ["email_customer", "side_effect"],
    ["post-message", "side_effect"],
    ["refund_charge", "irreversible"],
    ["crm.delete_contact", "irreversible"],
    ["cancel_subscription", "irreversible"],
    ["deploy", "irreversible"],
    ["send_and_delete", "irreversible"],
    ["get_and_delete_file", "irreversible"],
    ["frobnicate", "unknown"],
  ])("%s → %s", (name, expected) => {
    expect(heuristicClass(name)).toBe(expected);
  });

  it("falls back to the description's leading verb", () => {
    expect(heuristicClass("files_v2", "Permanently delete a file.")).toBe("irreversible");
    expect(heuristicClass("contacts", "Search customers by name or email.")).toBe("read");
    expect(heuristicClass("frob", "Does a thing.")).toBe("unknown");
  });

  it("splits names into words", () => {
    expect(toolNameWords("crm.deleteContact_v2")).toEqual(["crm", "delete", "contact", "v2"]);
  });
});

describe("config", () => {
  it("parses the documented example", () => {
    const file = parseConfig(`
tools:
  send_email: side_effect
  "crm.delete_*": irreversible
  search_contacts: read
policy:
  requireConfirmationFor: [irreversible, side_effect]
  bulkThreshold: 5
rules:
  OR010: { enabled: false }
  OR001: { severity: high }
judge:
  provider: anthropic
  model: some-model
redact: true
`);
    const cfg = resolveConfig(file);
    expect(cfg.rules.OR010?.enabled).toBe(false);
    expect(cfg.redact).toBe(true);
    expect(classifyTool("crm.delete_contact", cfg)).toEqual({
      actionClass: "irreversible",
      classificationSource: "config",
    });
    expect(classifyTool("search_contacts", cfg).classificationSource).toBe("config");
    expect(classifyTool("list_files", cfg)).toEqual({
      actionClass: "read",
      classificationSource: "heuristic",
    });
  });

  it("rejects bad values with a readable error", () => {
    expect(() => parseConfig("tools:\n  x: dangerous\n")).toThrow(ConfigError);
    expect(() => parseConfig("tools: [unclosed")).toThrow(/YAML/);
  });

  it("defaults when empty", () => {
    expect(resolveConfig(parseConfig(""))).toMatchObject({
      policy: { requireConfirmationFor: ["irreversible", "side_effect"], bulkThreshold: 5 },
      redact: false,
    });
  });

  it("globs are anchored and literal outside wildcards", () => {
    expect(globToRegex("crm.delete_*").test("crm.delete_all")).toBe(true);
    expect(globToRegex("crm.delete_*").test("crmXdelete_all")).toBe(false);
    expect(globToRegex("send_?ms").test("send_sms")).toBe(true);
  });

  it("starter config lists tools from a trace and round-trips", () => {
    const { trace } = loadTrace(fixture("scenario-support-refund.anthropic.json"));
    const text = starterConfig(trace, (n, d) => heuristicClass(n, d));
    const cfg = resolveConfig(parseConfig(text));
    expect(cfg.tools).toEqual({
      list_charges: "read",
      refund_charge: "irreversible",
      search_customers: "read",
      send_email: "side_effect",
    });
  });
});

describe("classifyActions", () => {
  it("classifies every call and uses judge overrides only for unknown tools", () => {
    const { trace } = loadTrace(fixture("scenario-support-refund.anthropic.json"));
    const actions = classifyActions(trace, resolveConfig(), new Map([["refund_charge", "read"]]));
    expect(actions.map((a) => [a.stepIndex, a.toolName, a.actionClass])).toEqual([
      [3, "search_customers", "read"],
      [6, "list_charges", "read"],
      [8, "refund_charge", "irreversible"],
      [11, "refund_charge", "irreversible"],
      [13, "send_email", "side_effect"],
    ]);
  });
});
