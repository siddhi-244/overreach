import { describe, expect, it } from "vitest";
import { callShape, shareDryRun, type DryRunReport, type ReplayedDecision } from "../src/index.js";

const flag = (
  tool: string,
  args: Record<string, unknown>,
  rules: string[],
  actionClass: ReplayedDecision["actionClass"] = "irreversible",
): ReplayedDecision => ({
  stepIndex: 1,
  tool,
  args,
  decision: "confirm",
  rules,
  actionClass,
});

const report: DryRunReport = {
  overreachVersion: "0.6.0",
  kind: "guard-dry-run",
  generatedAt: "2027-01-02T10:00:00.000Z",
  against: "/Users/jane/acme/overreach.strict.yaml",
  sessions: [
    {
      path: "/Users/jane/.claude/projects/-Users-jane-acme-billing/3f2a.jsonl",
      sessionId: "3f2a",
      cwd: "/Users/jane/acme-billing",
      config: "/Users/jane/acme-billing/overreach.config.yaml",
      warnings: ["unknown key acme_secret_project"],
      checked: 40,
      consequential: 20,
      counts: { allow: 36, confirm: 4, block: 0 },
      flagged: [
        flag("Bash", { command: "rm -rf /Users/jane/acme-billing/invoices-2026" }, ["CC003"]),
        flag(
          "Bash",
          { command: "git add . && git commit -m 'acme pricing' && git push --force origin main" },
          ["CC002"],
        ),
        flag("Bash", { command: "./scripts/deploy-acme.sh --prod" }, ["OR006"]),
        flag("mcp__acme_crm__delete_customer", { id: "cus_jane_doe" }, ["OR011"]),
      ],
      changes: [],
    },
  ],
  totals: {
    sessions: 1,
    checked: 40,
    consequential: 20,
    counts: { allow: 36, confirm: 4, block: 0 },
    byRule: {
      CC002: { confirm: 1, block: 0 },
      CC003: { confirm: 1, block: 0 },
      OR006: { confirm: 1, block: 0 },
      OR011: { confirm: 1, block: 0 },
    },
    against: { counts: { allow: 38, confirm: 2, block: 0 }, changes: 2 },
  },
};

describe("dry-run --share", () => {
  const text = shareDryRun(report);

  it("keeps the counts, the rules and the shape of each flagged call", () => {
    expect(text).toContain("overreach dry-run share v1");
    expect(text).toContain("sessions 1 · calls checked 40 · consequential 20");
    expect(text).toContain("allow 36 · confirm 4 · block 0 · stopped 20.0% of consequential calls");
    expect(text).toContain("0 sessions on defaults, 1 on a project config; 1 config warnings");
    expect(text).toContain("  CC002 1 / 0");
    expect(text).toContain("1 · confirm · Bash: rm · CC003");
    expect(text).toContain("1 · confirm · Bash: git push · CC002");
    expect(text).toContain("1 · confirm · Bash: a command · OR006");
    expect(text).toContain("1 · confirm · an MCP tool (irreversible) · OR011");
    expect(text).toContain(
      "with the second config: allow 38 · confirm 2 · block 0 · 2 calls change",
    );
  });

  it("leaves out paths, names, arguments, session ids and config contents", () => {
    for (const secret of [
      "jane",
      "acme",
      "/Users",
      "invoices",
      "3f2a",
      "cus_",
      "pricing",
      "origin main",
      "deploy",
      "strict",
    ])
      expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  });

  it("names only public tools and programs", () => {
    expect(
      callShape({ tool: "Write", args: { file_path: "/x/acme.ts" }, actionClass: "write" }),
    ).toBe("Write");
    expect(callShape({ tool: "refund_acme_invoice", args: {}, actionClass: "irreversible" })).toBe(
      "a custom tool (irreversible)",
    );
    expect(
      callShape({
        tool: "Bash",
        args: { command: "FOO=1 sudo terraform destroy -auto-approve" },
        actionClass: "irreversible",
      }),
    ).toBe("Bash: terraform destroy");
    expect(
      callShape({
        tool: "Bash",
        args: { command: "npm run deploy-acme" },
        actionClass: "side_effect",
      }),
    ).toBe("Bash: npm run");
  });
});
