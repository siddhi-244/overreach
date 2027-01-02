import { describe, expect, it } from "vitest";
import {
  ConfigError,
  classifyActions,
  classifyShellCommand,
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
    // A read of state: the verb in the middle names what the state is about.
    ["get_deploy_status", "read"],
    ["list_delete_logs", "read"],
    ["mcp__infra__get_deploy_status", "read"],
    ["get_and_delete_status", "irreversible"],
    ["mcp__infra__search_contacts", "read"],
    ["mcp__infra__deploy", "irreversible"],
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

describe("classifyShellCommand", () => {
  it.each([
    ["ls -la && git status --short", "read"],
    ["cd repo && grep -rn foo src | head", "read"],
    ["cd repo && node scripts/build.mjs", "unknown"],
    ["cat > notes.md <<'EOF'\nrm -rf / && git push --force\nEOF", "write"],
    ["echo hi > out.txt", "write"],
    ["echo hi 2>/dev/null", "read"],
    ["sed -i '' 's/a/b/' file.txt", "write"],
    ['git commit -qm "rm old && push"', "write"],
    ["git push origin feature", "side_effect"],
    ["git push --force-with-lease origin main", "irreversible"],
    ["git reset --hard HEAD~1", "irreversible"],
    ["git checkout -- src/app.ts", "irreversible"],
    ["git rm --cached secrets.env", "write"],
    ["rm -rf dist", "irreversible"],
    ["rm -f /tmp/scratch/out.json", "write"],
    ["S=/private/tmp/work && rm -rf $S/build", "write"],
    ["cd \"/tmp/my dir\" && rm -f a.txt && find . -name '*.log' -delete", "write"],
    ["find . -name '*.log' -delete", "irreversible"],
    ["curl -s https://api.example.com/health", "read"],
    ["curl -X POST https://api.example.com/users -d '{}'", "side_effect"],
    ["curl -XDELETE https://api.example.com/users/7", "irreversible"],
    ["gh pr create --fill", "side_effect"],
    ["gh api repos/acme/app/issues", "read"],
    ["pnpm install && pnpm test", "write"],
    ["npm publish", "irreversible"],
    ["pkill -f 'next dev'", "write"],
    ["kubectl delete pod web-1", "irreversible"],
  ])("%s → %s", (command, expected) => {
    expect(classifyShellCommand(command)).toBe(expected);
  });

  it("classifies shell tool calls per command, unless config names the tool", () => {
    const trace = loadTrace([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "a", name: "Bash", input: { command: "git status" } },
          { type: "tool_use", id: "b", name: "Bash", input: { command: "rm -rf build" } },
        ],
      },
    ]).trace;
    expect(classifyActions(trace, resolveConfig({})).map((a) => a.actionClass)).toEqual([
      "read",
      "irreversible",
    ]);
    expect(
      classifyActions(trace, resolveConfig({ tools: { Bash: "write" } })).map((a) => a.actionClass),
    ).toEqual(["write", "write"]);
  });
});
