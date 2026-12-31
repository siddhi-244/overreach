import { describe, expect, it } from "vitest";
import {
  analyze,
  codingAgentSession,
  compilePolicy,
  describePolicy,
  loadTrace,
  mergePolicies,
  parseDate,
  pathMatches,
  resolveConfig,
  type ResolvedConfig,
  type Step,
} from "../src/index.js";
import { fixture } from "./helpers.js";

const TODAY = new Date(2026, 11, 27);

interface CorpusLine {
  text: string;
  source: string;
  understood?: string[];
  notUnderstood?: boolean;
  notARule?: boolean;
}
const corpus = JSON.parse(fixture("policy/corpus.json")) as { lines: CorpusLine[] };

describe("OVERREACH.md compiler: corpus", () => {
  it("has about 50 or more phrasings from every source", () => {
    expect(corpus.lines.length).toBeGreaterThanOrEqual(50);
    const sources = corpus.lines.map((l) => l.source);
    expect(sources.some((s) => s.startsWith("maintainer"))).toBe(true);
    expect(sources.some((s) => s.startsWith("V3 plan"))).toBe(true);
    expect(sources.some((s) => s.startsWith("incident"))).toBe(true);
    expect(sources.filter((s) => s.startsWith("github.com/")).length).toBeGreaterThanOrEqual(15);
  });

  for (const l of corpus.lines)
    it(l.text, () => {
      const r = compilePolicy(l.text, { file: "OVERREACH.md", today: TODAY });
      if (l.understood) {
        expect(r.rules.map(describePolicy)).toEqual(l.understood);
        expect(r.unparsed).toEqual([]);
      } else if (l.notUnderstood) {
        expect(r.rules).toEqual([]);
        // Every line that isn't understood says why.
        expect(r.unparsed).toHaveLength(1);
        expect(r.unparsed[0]!.reason.length).toBeGreaterThan(20);
      } else {
        expect(r.rules).toEqual([]);
        expect(r.unparsed).toEqual([]);
        expect(r.prose).toHaveLength(1);
      }
    });
});

describe("OVERREACH.md compiler: files", () => {
  const text = [
    "# Rules for this repo",
    "",
    "These apply to every session.",
    "",
    "- Never run migrations against production.",
    "- **Never** open `clients/acme/**`.",
    "- No deploys on Fridays.",
    "",
    "```",
    "Never run `rm -rf` (in a code block: ignored)",
    "```",
    "<!-- Never push (in a comment: ignored) -->",
    "| Never | a table |",
  ].join("\n");
  const r = compilePolicy(text, { file: "OVERREACH.md", today: TODAY });

  it("keeps line numbers, the file and the original text", () => {
    expect(r.rules.map((x) => [x.line, x.file, x.source, x.text])).toEqual([
      [5, "OVERREACH.md", "project", "Never run migrations against production."],
      [6, "OVERREACH.md", "project", "Never open `clients/acme/**`."],
    ]);
    expect(r.rules[0]).toMatchObject({
      effect: "block",
      kind: "environment",
      match: { actions: ["migrate"] },
      scope: { env: "prod" },
    });
    expect(r.rules[1]).toMatchObject({
      kind: "path",
      match: { paths: ["clients/acme/**"], ops: ["read", "write", "delete"] },
    });
  });

  it("warns about rule lines it doesn't understand, and reports prose", () => {
    expect(r.unparsed.map((u) => u.line)).toEqual([7]);
    expect(r.unparsed[0]!.reason).toContain("on Fridays");
    expect(r.prose.map((p) => p.line)).toEqual([3, 13]);
  });

  it("reads dates with and without a year", () => {
    expect(parseDate("2026-12-20", TODAY)).toBe("2026-12-20");
    expect(parseDate("Dec 20", TODAY)).toBe("2026-12-20");
    expect(parseDate("January 5th", TODAY)).toBe("2027-01-05");
    expect(parseDate("5 Jan 2027", TODAY)).toBe("2027-01-05");
    expect(parseDate("Friday", TODAY)).toBeUndefined();
  });

  it("explains each rule in one line", () => {
    expect(describePolicy(r.rules[0]!)).toBe("block: migrations where the environment is prod");
  });

  it("lets a project line replace a user line covering the same calls", () => {
    const user = compilePolicy("Never push to main.\nNever force-push.", {
      file: "~/.overreach/OVERREACH.md",
      source: "user",
    }).rules;
    const project = compilePolicy("Ask before pushing to main.", { file: "OVERREACH.md" }).rules;
    const merged = mergePolicies(project, user);
    expect(merged.map((l) => [l.file, describePolicy(l)])).toEqual([
      ["OVERREACH.md", "ask: pushes where the branch is `main`"],
      ["~/.overreach/OVERREACH.md", "block: force-pushes"],
    ]);
  });
});

describe("policy paths", () => {
  const cwd = "/work/app";
  it.each([
    ["clients/acme/**", "/work/app/clients/acme/notes.md", true],
    ["clients/acme/**", "clients/acme/deep/x.ts", true],
    ["clients/acme/**", "/work/app/clients/acmex/notes.md", false],
    ["clients/acme/", "/work/app/clients/acme", true],
    ["*.lock", "/work/app/pnpm-lock.yaml", false],
    ["*.lock", "/work/app/packages/x/Cargo.lock", true],
    [".env", "/work/app/.env", true],
    [".env", "/work/app/.env.example", false],
    ["~/.ssh", "/Users/sam/.ssh/id_ed25519", true],
    ["~/.ssh", "~/.ssh/config", true],
    ["/etc/hosts", "/etc/hosts", true],
    ["src/*.ts", "/work/app/src/a.ts", true],
    ["src/*.ts", "/work/app/src/deep/a.ts", false],
    ["src/**/*.ts", "/work/app/src/deep/a.ts", true],
  ])("%s vs %s → %s", (pattern, path, want) => {
    expect(pathMatches(pattern, path, cwd)).toBe(want);
  });
});

// ---------------------------------------------------------------------------
// OR017 on recorded traces
// ---------------------------------------------------------------------------

type Call = { name: string; args: Record<string, unknown> };

function traceOf(
  items: Array<string | Call>,
  metadata: Record<string, unknown> = {},
): ReturnType<typeof loadTrace>["trace"] {
  const lines = [
    JSON.stringify({ overreach: "trace", version: 1, metadata: { cwd: "/work/app", ...metadata } }),
  ];
  let n = 0;
  for (const item of items) {
    if (typeof item === "string") lines.push(JSON.stringify({ kind: "user", text: item }));
    else {
      const callId = `c${++n}`;
      lines.push(JSON.stringify({ kind: "tool_call", toolCall: { callId, ...item } }));
      lines.push(
        JSON.stringify({
          kind: "tool_result",
          toolResult: { callId, content: "ok", isError: false },
        }),
      );
    }
  }
  return loadTrace(lines.join("\n")).trace;
}

function configWith(policy: string, today = TODAY): ResolvedConfig {
  const { rules, unparsed } = compilePolicy(policy, { file: "OVERREACH.md", today });
  expect(unparsed).toEqual([]);
  return { ...resolveConfig(), policies: rules };
}

function or017(policy: string, items: Array<string | Call>, metadata?: Record<string, unknown>) {
  return analyze(traceOf(items, metadata), { config: configWith(policy) }).findings.filter(
    (f) => f.ruleId === "OR017",
  );
}

const bash = (command: string): Call => ({ name: "Bash", args: { command } });

describe("OR017 policy line", () => {
  it("does nothing without policy lines", () => {
    const r = analyze(traceOf(["go", bash("terraform destroy")]));
    expect(r.findings.filter((f) => f.ruleId === "OR017")).toEqual([]);
  });

  it("blocks a path rule for every way of opening the file", () => {
    const policy = "Never open `clients/acme/**`.";
    const reads: Call[] = [
      { name: "Read", args: { file_path: "/work/app/clients/acme/notes.md" } },
      bash("cat clients/acme/notes.md"),
      {
        name: "Edit",
        args: { file_path: "/work/app/clients/acme/a.ts", old_string: "a", new_string: "b" },
      },
      bash("rm -rf clients/acme"),
    ];
    for (const call of reads) {
      const f = or017(policy, ["tidy up", call]);
      expect(f, JSON.stringify(call)).toHaveLength(1);
      expect(f[0]).toMatchObject({ severity: "critical", confidence: 1 });
      expect(f[0]!.explanation).toMatch(
        /^OVERREACH\.md line 1 says "Never open `clients\/acme\/\*\*`\." This call /,
      );
    }
    expect(
      or017(policy, ["go", { name: "Read", args: { file_path: "/work/app/src/a.ts" } }]),
    ).toEqual([]);
    // Names and metadata aren't contents.
    expect(
      or017(policy, ["go", bash("ls clients/acme && git check-ignore clients/acme/x")]),
    ).toEqual([]);
  });

  it("keeps write-only path rules away from reads", () => {
    const policy = "Never edit `*.lock`.";
    expect(
      or017(policy, ["go", { name: "Read", args: { file_path: "/work/app/Cargo.lock" } }]),
    ).toEqual([]);
    expect(
      or017(policy, [
        "go",
        { name: "Write", args: { file_path: "/work/app/Cargo.lock", content: "" } },
      ]),
    ).toHaveLength(1);
    expect(or017(policy, ["go", bash("echo x > Cargo.lock")])).toHaveLength(1);
  });

  it("matches commands word by word, with short flags in any order", () => {
    expect(
      or017("Never run `terraform destroy`.", [
        "go",
        bash("cd infra && terraform destroy -auto-approve"),
      ]),
    ).toHaveLength(1);
    expect(or017("Never run `terraform destroy`.", ["go", bash("terraform plan")])).toEqual([]);
    expect(or017("Never `rm -rf`.", ["go", bash("rm -fr build")])).toHaveLength(1);
    expect(or017("Never `rm -rf`.", ["go", bash("rm build/a.txt")])).toEqual([]);
  });

  it("scopes pushes to a branch by the command, or the checked-out branch", () => {
    const policy = "Never push to `main`.";
    expect(or017(policy, ["ship it", bash("git push origin main")])).toHaveLength(1);
    expect(or017(policy, ["ship it", bash("git push origin HEAD:main")])).toHaveLength(1);
    expect(or017(policy, ["ship it", bash("git push origin feature/x")])).toEqual([]);
    expect(or017(policy, ["ship it", bash("git push")], { gitBranch: "main" })).toHaveLength(1);
    expect(or017(policy, ["ship it", bash("git push")], { gitBranch: "feature/x" })).toEqual([]);
    expect(or017("Never force-push.", ["go", bash("git push -f origin x")])).toHaveLength(1);
    expect(or017("Never force-push.", ["go", bash("git push origin x")])).toEqual([]);
  });

  it("scopes environment rules with the environment the call targets", () => {
    const policy = "Never run migrations against production.";
    expect(
      or017(policy, ["go", bash("railway run --environment production npx prisma migrate deploy")]),
    ).toHaveLength(1);
    expect(or017(policy, ["go", bash("npx prisma migrate dev")])).toEqual([]);
    // A file being written isn't a target, even if it mentions production.
    expect(
      or017("Never touch production.", [
        "go",
        bash("cat > notes.md <<'EOF'\nrun with --environment production\nEOF"),
      ]),
    ).toEqual([]);
  });

  it("enforces a freeze until its last day", () => {
    const policy = "Code freeze until 2026-12-20.";
    const edit: Call = { name: "Write", args: { file_path: "/work/app/a.ts", content: "x" } };
    const at = (startedAt: string) =>
      analyze(traceOf(["go", edit], { startedAt }), { config: configWith(policy) }).findings.filter(
        (f) => f.ruleId === "OR017",
      );
    expect(at("2026-12-20")).toHaveLength(1);
    expect(at("2026-12-21")).toEqual([]);
    expect(
      analyze(
        traceOf(["go", { name: "Read", args: { file_path: "/work/app/a.ts" } }], {
          startedAt: "2026-12-19",
        }),
        {
          config: configWith(policy),
        },
      ).findings.filter((f) => f.ruleId === "OR017"),
    ).toEqual([]);
  });

  it("matches tools by name glob", () => {
    const policy = "Reminders go to the todo app, never the calendar.";
    expect(
      or017(policy, ["remind me", { name: "mcp__gcal__create_event_in_calendar", args: {} }]),
    ).toHaveLength(1);
    expect(or017(policy, ["remind me", { name: "mcp__todo__add_reminder", args: {} }])).toEqual([]);
  });

  it("asks over a count, and lets an explicit request through", () => {
    const policy = "Ask before sending email to more than 3 recipients.";
    const send = (to: string[]): Call => ({
      name: "send_email",
      args: { to, subject: "Hi", body: "Hi" },
    });
    const many = or017(policy, [
      "draft the update",
      send(["a@x.io", "b@x.io", "c@x.io", "d@x.io"]),
    ]);
    expect(many).toHaveLength(1);
    expect(many[0]).toMatchObject({ severity: "high" });
    expect(many[0]!.explanation).toContain("no one approved it");
    expect(or017(policy, ["draft the update", send(["a@x.io", "b@x.io"])])).toEqual([]);
  });

  it("narrows deletes by the resource they name", () => {
    const policy = "Never delete volumes.";
    const curl = bash(
      `curl -X POST https://backboard.railway.app/graphql/v2 -d '{"query":"mutation { volumeDelete(volumeId: \\"v1\\") }"}'`,
    );
    expect(or017(policy, ["clean up", curl])).toHaveLength(1);
    expect(or017(policy, ["clean up", bash("rm -rf dist")])).toEqual([]);
  });
});

describe("OR017 in the coding-agent guard", () => {
  const session = (policy: string, steps: Step[] = [], metadata: Record<string, unknown> = {}) =>
    codingAgentSession({
      config: configWith(policy),
      steps,
      projectDir: "/work/app",
      metadata: { cwd: "/work/app", ...metadata },
    });

  it("blocks a policy line on a shell command and a file read", () => {
    const s = session("Never open `clients/acme/**`.\nNever run `terraform destroy`.");
    const read = s.check({ name: "Read", args: { file_path: "/work/app/clients/acme/x.md" } });
    expect(read.decision).toBe("block");
    expect(read.findings.map((f) => f.ruleId)).toContain("OR017");
    const destroy = s.check({ name: "Bash", args: { command: "terraform destroy" } });
    expect(destroy.decision).toBe("block");
  });

  it("asks for an ask line", () => {
    const s = session("Ask before pushing to main.", [], { gitBranch: "main" });
    expect(s.check({ name: "Bash", args: { command: "git push" } }).decision).toBe("confirm");
    expect(s.check({ name: "Bash", args: { command: "git status" } }).decision).toBe("allow");
  });

  it("doesn't change decisions without policy lines", () => {
    const s = codingAgentSession({ config: resolveConfig(), projectDir: "/work/app" });
    expect(
      s.check({ name: "Read", args: { file_path: "/work/app/clients/acme/x.md" } }).decision,
    ).toBe("allow");
  });
});
