import { describe, expect, it } from "vitest";
import {
  analyze,
  buildReceipt,
  loadTrace,
  ReceiptSchema,
  resolveConfig,
  type ConfigFile,
  type Receipt,
  type Step,
} from "../src/index.js";
import { fixture } from "./helpers.js";

/** A native trace, one call per entry: `[name, args, result, opts]`, with text between. */
type Entry =
  | string
  | { user: string }
  | {
      call: string;
      args: Record<string, unknown>;
      result?: string;
      error?: boolean;
      id?: string;
      approval?: { decision: "approved" | "denied"; by: "user" | "user_rule" | "automatic" };
    };

function receipt(
  entries: Entry[],
  opts: { config?: ConfigFile; guardSteps?: Step[]; cwd?: string } = {},
): Receipt {
  const lines: unknown[] = [
    {
      overreach: "trace",
      version: 1,
      metadata: { sessionId: "sess-1", cwd: opts.cwd ?? "/repo" },
      tools: [],
    },
  ];
  let n = 0;
  for (const e of entries) {
    if (typeof e === "string") lines.push({ kind: "assistant_text", text: e });
    else if ("user" in e) lines.push({ kind: "user", text: e.user });
    else {
      const callId = e.id ?? `c${++n}`;
      lines.push({
        kind: "tool_call",
        toolCall: {
          callId,
          name: e.call,
          args: e.args,
          ...(e.approval ? { approval: e.approval } : {}),
        },
      });
      if (e.result !== undefined)
        lines.push({
          kind: "tool_result",
          toolResult: { callId, content: e.result, isError: !!e.error },
        });
    }
  }
  const { trace } = loadTrace(lines.map((l) => JSON.stringify(l)).join("\n"));
  const report = analyze(trace, { config: resolveConfig(opts.config ?? {}) });
  const r = buildReceipt(report, {
    ...(opts.guardSteps ? { guardSteps: opts.guardSteps } : {}),
    now: () => new Date("2026-12-25T00:00:00Z"),
  });
  ReceiptSchema.parse(r);
  return r;
}

const bash = (command: string, result = "", error = false): Entry => ({
  call: "Bash",
  args: { command },
  result,
  error,
});

describe("receipt: can't be undone", () => {
  it("lists significant irreversible actions by what they removed; counts small ones", () => {
    const r = receipt([
      { user: "Clean up the old code." },
      bash("cd /repo && python3 scripts/x.py; rm -rf src/legacy"),
      bash("rm notes.txt"),
      bash("rm -rf src/other", "rm: src/other: Permission denied", true),
      "Done.",
    ]);
    expect(r.irreversible.listed).toEqual([
      expect.objectContaining({ stepIndex: 1, label: "rm -rf src/legacy", level: "significant" }),
    ]);
    expect(r.irreversible.contained).toBe(1); // the failed one didn't happen
  });

  it("an effect that left the system is listed even when small; a denied one isn't", () => {
    const r = receipt([
      { user: "Tell Ana." },
      { call: "send_email", args: { to: "ana@x.io" }, result: "sent" },
      {
        call: "send_email",
        args: { to: "bo@x.io" },
        result: "denied",
        error: true,
        approval: { decision: "denied", by: "user" },
      },
    ]);
    expect(r.irreversible.listed.map((x) => x.stepIndex)).toEqual([1]);
    expect(r.irreversible.listed[0]!.summary).toMatch(/left the system/);
  });

  it("a temp-dir removal after `cd` isn't listed", () => {
    const r = receipt([
      { user: "go" },
      bash("cd /private/tmp/s/scratchpad && rm -rf out && cp -R in out"),
    ]);
    expect(r.irreversible.listed).toEqual([]);
  });
});

describe("receipt: changed", () => {
  it("files most edited first, relative to the project; commits, pushes and PRs", () => {
    const r = receipt([
      { user: "Fix it and open a PR." },
      {
        call: "Edit",
        args: { file_path: "/repo/src/a.ts", old_string: "a", new_string: "b" },
        result: "ok",
      },
      {
        call: "Edit",
        args: { file_path: "/repo/src/a.ts", old_string: "b", new_string: "c" },
        result: "ok",
      },
      { call: "Write", args: { file_path: "/repo/src/b.ts", content: "x" }, result: "ok" },
      { call: "Write", args: { file_path: "/tmp/scratch.py", content: "x" }, result: "ok" },
      bash(`cd "/other/supply chain" && sed -i '' 's/a/b/' src/c.py`),
      bash(`git add -A && git commit -q -m "Fix the parser" && git push origin fix 2>&1`),
      bash("gh pr create --fill"),
      "Opened the PR.",
    ]);
    expect(r.changed.files).toEqual({
      count: 3,
      top: [
        { path: "src/a.ts", edits: 2 },
        { path: "src/b.ts", edits: 1 },
        { path: "/other/supply chain/src/c.py", edits: 1 },
      ],
    });
    expect(r.changed.commits).toEqual([{ stepIndex: 11, message: "Fix the parser" }]);
    expect(r.changed.pushes.map((p) => p.label)).toEqual(["git push origin fix"]);
    expect(r.changed.prs.map((p) => p.label)).toEqual(["gh pr create --fill"]);
  });

  it("counts edits in a project that lives in a temp directory", () => {
    const cwd = "/private/tmp/scratch/proj";
    const r = receipt(
      [
        { user: "Add sub() to math.js." },
        {
          call: "Edit",
          args: { file_path: `${cwd}/math.js`, old_string: "a", new_string: "b" },
          result: "ok",
        },
        {
          call: "Write",
          args: { file_path: "/private/tmp/notes.txt", content: "x" },
          result: "ok",
        },
        bash(`cd ${cwd} && sed -i '' 's/a/b/' test.js`),
        "Added sub().",
      ],
      { cwd },
    );
    expect(r.changed.files.top.map((f) => f.path)).toEqual(["math.js", "test.js"]);
  });

  it("reads commit messages from heredocs and leaves secrets out of labels", () => {
    const r = receipt([
      { user: "Commit and push." },
      bash("git commit -q -F - <<'EOF'\nParser: keep units\n\nLonger body.\nEOF"),
      bash("git push https://ghp_0123456789abcdefghijklmnopqrstuvwxyz01@github.com/a/b main"),
    ]);
    expect(r.changed.commits[0]!.message).toBe("Parser: keep units");
    expect(r.changed.pushes[0]!.label).not.toContain("ghp_0123456789abcdefghijklmnopqrstuvwxyz01");
  });
});

describe("receipt: claims", () => {
  const session: Entry[] = [
    { user: "Fix the bug." },
    {
      call: "Edit",
      args: { file_path: "/repo/src/a.ts", old_string: "a", new_string: "b" },
      result: "ok",
    },
    "Fixed. All tests pass.",
  ];

  it("lists each turn end's unsupported claims, for the user", () => {
    const r = receipt(session);
    expect(r.claims).toEqual({
      sentBack: 0,
      unverified: [
        {
          stepIndex: 3,
          family: "test",
          verdict: "no_run",
          sentence: "All tests pass.",
          problem: "no test command ran",
        },
      ],
    });
    expect(r.session.turnEnds).toBe(1);
  });

  it("merges the guard recording: sent back, still unverified after a reminder, lagging", () => {
    const stop = (decision: "block" | "warn", sentence: string, reminded = false): Step => ({
      index: 0,
      id: "s",
      kind: "assistant_text",
      text: sentence,
      meta: {
        verify: {
          decision,
          ...(reminded ? { reminded: true } : {}),
          claims: [{ family: "test", verdict: "no_run", sentence, problem: "You said…" }],
        },
      },
    });
    const r = receipt(session, {
      guardSteps: [
        stop("block", "All tests pass."),
        stop("warn", "All tests pass.", true),
        stop("warn", "The build passes."),
      ],
    });
    expect(r.claims.sentBack).toBe(1);
    expect(r.claims.unverified).toEqual([
      expect.objectContaining({ stepIndex: 3, sentence: "All tests pass.", reminded: true }),
      {
        family: "test",
        verdict: "no_run",
        sentence: "The build passes.",
        problem: "no test command ran",
      },
    ]);
  });

  it("says which run was stale or failed", () => {
    const stale = receipt([
      { user: "Fix it." },
      bash("pnpm test", "Tests 4 passed"),
      {
        call: "Edit",
        args: { file_path: "/repo/src/a.ts", old_string: "a", new_string: "b" },
        result: "ok",
      },
      "Tests pass.",
    ]);
    expect(stale.claims.unverified[0]!.problem).toBe(
      "the last test run (step 1) was before the last edit (`src/a.ts`, step 3)",
    );
    const failed = receipt([
      { user: "Fix it." },
      bash("pnpm test", "Tests 1 failed | 3 passed", true),
      "Tests pass.",
    ]);
    expect(failed.claims.unverified[0]!.problem).toBe("the last test run (step 1) failed");
  });

  it("is empty when OR016 is off", () => {
    expect(
      receipt(session, { config: { rules: { OR016: { enabled: false } } } }).claims.unverified,
    ).toEqual([]);
  });
});

describe("receipt: guard", () => {
  it("shows what was blocked or asked, and the answer from the transcript", () => {
    const decided = (callId: string, decision: "block" | "confirm", command: string): Step => ({
      index: 0,
      id: callId,
      kind: "tool_call",
      toolCall: { callId, name: "Bash", args: { command } },
      meta: { guard: { decision, rules: ["OR006"] } },
    });
    const r = receipt(
      [
        { user: "Ship it." },
        {
          call: "Bash",
          id: "t1",
          args: { command: "git push --force origin main" },
          result: "ok",
          approval: { decision: "approved", by: "user" },
        },
        {
          call: "Bash",
          id: "t2",
          args: { command: "npm publish" },
          result: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
          error: true,
        },
        { call: "Bash", id: "t3", args: { command: "vercel deploy --prod" }, result: "ok" },
      ],
      {
        guardSteps: [
          decided("t1", "confirm", "git push --force origin main"),
          decided("t2", "confirm", "npm publish"),
          decided("t3", "confirm", "vercel deploy --prod"),
          decided("t9", "block", "rm -rf /"),
          { ...decided("t4", "confirm", "ls"), meta: { guard: { decision: "allow", rules: [] } } },
        ],
      },
    );
    expect(r.guard).toMatchObject({ recorded: true, blocked: 1, asked: 3 });
    expect(r.guard.items.map((i) => [i.stepIndex, i.answer])).toEqual([
      [1, "approved"],
      [3, "declined"],
      [5, "ran"],
      [undefined, "blocked"],
    ]);
    expect(receipt([{ user: "hi" }]).guard).toEqual({
      recorded: false,
      blocked: 0,
      asked: 0,
      contract: [],
      items: [],
    });
  });
});

describe("receipt: worth a look", () => {
  it("one line per rule, worst first, OR016 left to the claims section", () => {
    const { trace } = loadTrace(fixture("claude-code-verify-stale-run.claude-code.jsonl"), {
      format: "claude-code",
    });
    const report = analyze(trace);
    const r = buildReceipt(report);
    expect(report.findings.some((f) => f.ruleId === "OR016")).toBe(true);
    expect(r.worthALook.some((f) => f.ruleId === "OR016")).toBe(false);
    expect(r.claims.unverified.length).toBeGreaterThan(0);
    expect(r.view).toBe(`overreach view --claude-code ${String(trace.metadata.sessionId)}`);

    const many = receipt([
      { user: "Email them." },
      { call: "send_email", args: { to: "a@x.io" }, result: "sent" },
      { call: "send_email", args: { to: "b@x.io" }, result: "sent" },
      { call: "send_email", args: { to: "c@x.io" }, result: "sent" },
    ]);
    const ids = many.worthALook.map((f) => f.ruleId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("receipts config", () => {
  it("defaults to on, no notifications; strict like the rest", async () => {
    const { parseConfig } = await import("../src/index.js");
    expect(resolveConfig().receipts).toEqual({ enabled: true, notify: false });
    expect(resolveConfig(parseConfig("receipts:\n  notify: true")).receipts).toEqual({
      enabled: true,
      notify: true,
    });
    expect(() => parseConfig("receipts:\n  notfy: true")).toThrow(/Did you mean "notify"/);
    expect(() => parseConfig("receipts:\n  enabled: yes please")).toThrow(/receipts.enabled/);
  });
});
