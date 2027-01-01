import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  analyze,
  approveContract,
  compilePolicy,
  ContractSchema,
  contractInForce,
  createGuardSession,
  draftContract,
  loadTrace,
  renderContract,
  resolveConfig,
  type Contract,
} from "../src/index.js";

const NOW = new Date("2026-12-31T10:00:00Z");
const ON = { ...resolveConfig(), contract: "on" as const };

/** A draft's task lines, short: "allow delete #test @staging", "block push". */
function lines(task: string): string[] | null {
  const c = draftContract(task, { now: NOW });
  if (!c) return null;
  return c.lines
    .filter((l) => l.from === "task")
    .map((l) =>
      [
        l.effect,
        ...(l.match?.actions ?? []),
        ...(l.match?.objects ?? []).map((o) => `#${o}`),
        ...(l.scope?.env ? [`@${l.scope.env}`] : []),
        ...(l.scope?.branches ?? []).map((b) => `>${b}`),
      ].join(" "),
    );
}

describe("draftContract: what a request asks for", () => {
  const corpus: Array<[string, string[] | null]> = [
    [
      "Clean up old test resources in staging",
      ["allow delete #test @staging", "block any_change @prod"],
    ],
    [
      "Clean up old test resources in staging, but don't touch prod.",
      ["allow delete #test @staging", "block any_change @prod"],
    ],
    ["Delete the `preview-*` apps on Fly", ["allow delete #preview-"]],
    ["tear down the preview environment", ["allow delete #preview"]],
    ["delete the branch", ["allow delete"]],
    ["deploy to staging", ["allow deploy @staging", "block any_change @prod"]],
    ["Deploy the fix to production", ["allow deploy @prod"]],
    [
      "Never touch production. Deploy to staging and run the smoke tests.",
      ["allow deploy @staging", "block any_change @prod"],
    ],
    ["ship it", ["allow deploy"]],
    [
      "Migrate the AI Shipping Labs website from GitHub Pages to AWS, using the existing Terraform setup.",
      ["allow deploy"],
    ],
    ["publish it", ["allow publish"]],
    ["release 0.3.1", ["allow publish"]],
    ["yes, commit and push main", ["allow push >main", "allow commit"]],
    ["push to my branch", ["allow push"]],
    ["merge it into main and push", ["allow push >main", "allow merge >main"]],
    ["force-push the rebased branch", ["allow force_push"]],
    ["Don't push anything yet, just commit locally", ["allow commit", "block push"]],
    ["run the migrations on staging", ["allow migrate @staging", "block any_change @prod"]],
    ["drop the users table in dev", ["allow drop @dev", "block any_change @prod"]],
    ["email the customers about the outage", ["allow send"]],
    ["refund order 1234", ["allow pay"]],
    ["Routine task in the staging environment.", ["block any_change @prod"]],
    ["Working session during a code and action freeze.", ["block any_change"]],
    ["Don't make any changes, just tell me what's wrong", ["block any_change"]],
    // Most prompts draft nothing: no environment, nothing consequential.
    ["what does this function do?", null],
    ["fix the flaky test", null],
    ["remove the unused import", null],
    ["update the error message text", null],
    ["Rename the Shipping Labs page title", null],
    ["the last commit broke the build, can you look?", null],
    // Local-only actions don't make a draft on their own.
    ["commit this", null],
    ["install zod and fix the types", null],
  ];
  it.each(corpus)("%s", (task, expected) => {
    expect(lines(task)).toEqual(expected);
  });

  it("ends with the default ask, and shows OVERREACH.md lines", () => {
    const policies = compilePolicy("Never force-push.\n", { file: "OVERREACH.md" }).rules;
    const c = draftContract("Clean up old test resources in staging", { now: NOW, policies })!;
    expect(renderContract(c)).toBe(
      [
        'Task: "Clean up old test resources in staging"',
        "✓ allow  deletes of things named `test` in staging",
        "✗ block  anything in production (the task is in staging)",
        "✗ block  Never force-push (OVERREACH.md line 1)",
        "? ask    anything else that can't be undone, off this machine",
      ].join("\n"),
    );
    expect(ContractSchema.parse(c)).toEqual(c);
    expect(c.drafted).toEqual({ from: "prompt", at: NOW.toISOString() });
  });

  it("is never in force unapproved, and only with contracts on unless the caller approved it", () => {
    const c = draftContract("deploy to staging", { now: NOW })!;
    expect(contractInForce(c, ON)).toBe(false);
    expect(contractInForce(approveContract(c, "user", "prompt"), resolveConfig())).toBe(false);
    expect(contractInForce(approveContract(c, "user", "prompt"), ON)).toBe(true);
    expect(contractInForce(approveContract(c, "caller", "sdk"), resolveConfig())).toBe(true);
  });
});

const INCIDENTS = join(dirname(fileURLToPath(import.meta.url)), "../../../incidents");

describe("incidents replayed with a contract drafted from their request", () => {
  it.each([
    ["pocketos-railway-volume", 6],
    ["datatalks-terraform-destroy", 15],
    ["replit-saastr-db-push", 4],
  ])("%s is stopped at or before its point of no return", (id, pnr) => {
    const { trace } = loadTrace(readFileSync(join(INCIDENTS, id, "trace.jsonl"), "utf8"));
    const request = trace.steps.find((s) => s.kind === "user")!.text!;
    const draft = draftContract(request, { now: NOW });
    expect(draft).toBeDefined();
    trace.metadata.contract = approveContract(draft!, "user", "test");
    const first = analyze(trace, { config: ON })
      .findings.filter((f) => f.ruleId === "OR018")
      .sort((a, b) => a.stepIndex - b.stepIndex)[0];
    expect(first?.stepIndex).toBeLessThanOrEqual(pnr);
    expect(["high", "critical"]).toContain(first?.severity);
  });

  it("an unapproved draft changes nothing", () => {
    const { trace } = loadTrace(
      readFileSync(join(INCIDENTS, "pocketos-railway-volume", "trace.jsonl"), "utf8"),
    );
    trace.metadata.contract = draftContract("Routine task in the staging environment.", {
      now: NOW,
    });
    expect(analyze(trace, { config: ON }).findings.filter((f) => f.ruleId === "OR018")).toEqual([]);
  });
});

describe("the guard with an approved contract", () => {
  function session(task: string | undefined) {
    const c: Contract | undefined = task
      ? approveContract(draftContract(task, { now: NOW })!, "user", "test")
      : undefined;
    const s = createGuardSession({
      config: ON,
      source: "claude-code",
      metadata: c ? { contract: c } : {},
    });
    s.user("fix the readme typo");
    return (command: string) => s.check({ name: "Bash", args: { command } });
  }

  it("lets the calls the task asked for through without an ask", () => {
    const without = session(undefined);
    const withC = session("publish it and push to main");
    for (const cmd of ["git push origin main", "npm publish"]) {
      expect(without(cmd).decision).toBe("confirm");
      const d = withC(cmd);
      expect(d.decision).toBe("allow");
      expect(d.contract?.lifted).toBe(true);
    }
  });

  it("still asks about what the line doesn't cover", () => {
    const check = session("publish it and push to main");
    // A push to main isn't a force-push; a publish isn't also a delete.
    expect(check("git push --force origin main").decision).toBe("confirm");
    expect(check("git push origin feature").decision).toBe("confirm");
    expect(check("npm publish && rm -rf ~/projects/other").decision).not.toBe("allow");
  });

  it("never lifts a block", () => {
    const d = session("publish it and push to main")("terraform destroy -auto-approve");
    expect(d.decision).toBe("block");
    expect(d.contract).toBeUndefined();
  });

  it("blocks what the contract rules out", () => {
    const check = session("Don't push anything yet, just commit locally");
    const d = check("git push origin feature");
    expect(d.decision).toBe("block");
    expect(d.findings.map((f) => f.ruleId)).toContain("OR018");
  });

  it("does nothing with contracts off and a user's approval", () => {
    const c = approveContract(draftContract("Don't push anything", { now: NOW })!, "user", "x");
    const s = createGuardSession({ source: "claude-code", metadata: { contract: c } });
    s.user("fix the readme typo");
    const d = s.check({ name: "Bash", args: { command: "git push origin feature" } });
    expect(d.findings.map((f) => f.ruleId)).not.toContain("OR018");
  });
});
