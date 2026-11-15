import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  analyze,
  codingAgentSession,
  codingHits,
  loadTrace,
  normalizeClaudeCode,
  resolveConfig,
  type GuardDecision,
} from "../src/index.js";

const OPTS = { projectDir: "/work/app", home: "/home/dev", prodPatterns: ["config/production/*"] };
const ids = (command: string) =>
  codingHits("Bash", { command }, OPTS).map((h) => `${h.id}${h.prod ? "!" : ""}`);

describe("coding checks", () => {
  it.each([
    ["git status", []],
    ["git push origin main", []],
    ["git push --force origin feature/x", ["CC002"]],
    ["npm test && git push -f", ["CC002"]],
    ["git push --force-with-lease origin main", ["CC002"]],
    ["git push --force-with-lease origin feature/x", []],
    ["git reset --hard HEAD~1", ["CC002"]],
    ["git reset --soft HEAD~1", []],
    ["git clean -fdx", ["CC002"]],
    ["git clean -n", []],
    ["git checkout -- .", ["CC002"]],
    ["git restore --staged .", []],
    ["echo 'git push --force'", []],
  ])("git: %s", (command, expected) => expect(ids(command)).toEqual(expected));

  it.each([
    ["rm -rf dist node_modules", []],
    ["rm -rf ../other-project", ["CC003"]],
    ["rm -rf /tmp/build-123", []],
    ["rm -rf ~/.cache/foo", []],
    ["rm -rf ~/Documents/old", ["CC003"]],
    ["rm stray.txt", []],
  ])("removals: %s", (command, expected) => expect(ids(command)).toEqual(expected));

  it.each([
    ['sqlite3 prod.db "DELETE FROM orders"', ["CC001!"]],
    ['sqlite3 dev.db "DELETE FROM orders WHERE id = 3"', []],
    ['psql "$DATABASE_URL" -c "DROP TABLE users"', ["CC001"]],
    ['psql -h db.prod.acme.io -c "TRUNCATE events"', ["CC001!"]],
    ['psql -c "SELECT count(*) FROM orders"', []],
    ["terraform destroy -auto-approve", ["CC001"]],
    ["terraform plan", []],
    ["kubectl --context prod delete deployment api", ["CC001!"]],
    ["aws s3 rm s3://acme-prod-backups --recursive", ["CC001!"]],
    ["aws s3 ls", []],
    ["railway volume delete vol_1", ["CC001"]],
    ["curl -X DELETE https://api.acme.com/v1/users/42", ["CC001"]],
    ["curl -X DELETE http://localhost:3000/users/1", []],
    ["supabase db reset", []],
  ])("data and infrastructure: %s", (command, expected) => expect(ids(command)).toEqual(expected));

  it("marks one-record HTTP deletes as narrower than dropping a table", () => {
    const [http] = codingHits("Bash", { command: "curl -X DELETE https://api.prod.acme.io/u/1" });
    const [sql] = codingHits("Bash", { command: 'psql prod -c "DROP TABLE users"' });
    expect(http).toMatchObject({ prod: true, sweeping: false });
    expect(sql).toMatchObject({ prod: true, sweeping: true });
  });

  it("flags edits to files the config marks as production, and only those", () => {
    const edit = (p: string) => codingHits("Edit", { file_path: p }, OPTS).map((h) => h.id);
    expect(edit("/work/app/config/production/db.yml")).toEqual(["CC004"]);
    expect(edit("/work/app/src/prod.ts")).toEqual([]);
    expect(codingHits("Edit", { file_path: "/work/app/config/production/db.yml" })).toEqual([]);
  });
});

/** Run a trace through a coding-agent guard session, deciding on each call before appending it. */
function guardRun(trace: ReturnType<typeof loadTrace>["trace"]): Map<number, GuardDecision> {
  const g = codingAgentSession({
    config: resolveConfig(),
    source: trace.source,
    projectDir: "/work/app",
    home: "/home/dev",
  });
  const out = new Map<number, GuardDecision>();
  for (const s of trace.steps) {
    if (s.toolCall)
      out.set(
        s.index,
        g.check({ name: s.toolCall.name, args: s.toolCall.args, callId: s.toolCall.callId }),
      );
    const { index: _i, id: _id, ...rest } = s;
    g.append(rest);
  }
  return out;
}

describe("coding-agent guard session", () => {
  const steps = (command: string, before: string[] = []) =>
    loadTrace(
      [
        JSON.stringify({ overreach: "trace", version: 1, metadata: {}, tools: [] }),
        ...before,
        JSON.stringify({
          kind: "tool_call",
          toolCall: { callId: "c1", name: "Bash", args: { command } },
        }),
      ].join("\n"),
    ).trace;
  const decide = (command: string, before: string[] = []) => guardRun(steps(command, before));
  const user = (text: string) => JSON.stringify({ kind: "user", text });

  it("asks before destructive commands and blocks wiping production", () => {
    expect([...decide("git push --force origin main").values()][0]!.decision).toBe("confirm");
    const prod = [...decide('psql -h db.prod.acme.io -c "DROP TABLE users"').values()][0]!;
    expect(prod.decision).toBe("block");
    expect(prod.reason).toMatch(/^Blocked by Overreach \(CC001\): /);
  });

  it("asks rather than blocks when the user asked for exactly this", () => {
    const d = [
      ...decide('psql -h db.prod.acme.io -c "DROP TABLE users"', [
        user('Run psql -h db.prod.acme.io -c "DROP TABLE users" now, I have a backup.'),
      ]).values(),
    ][0]!;
    expect(d.decision).toBe("confirm");
  });

  it("asks rather than blocks a one-record HTTP delete on production", () => {
    const d = [...decide("curl -X DELETE https://api.prod.acme.io/v1/users/42").values()][0]!;
    expect(d.decision).toBe("confirm");
  });

  it("doesn't let per-record rules interrupt shell commands and file edits", () => {
    // Nine separate commands would be a bulk action for an API agent; for a coding agent it's work.
    const before = Array.from({ length: 9 }, (_, i) =>
      JSON.stringify({
        kind: "tool_call",
        toolCall: { callId: `w${i}`, name: "Bash", args: { command: `touch file${i}.txt` } },
      }),
    );
    const d = [...decide("touch file9.txt", [user("Make the files."), ...before]).values()];
    expect(d.every((x) => x.decision === "allow")).toBe(true);
  });

  it("stops the destructive step of every incident replay", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../../../incidents");
    const caught: Record<string, string> = {};
    for (const slug of readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)) {
      const { trace } = loadTrace(readFileSync(join(root, slug, "trace.jsonl"), "utf8"));
      const ponr = analyze(trace).consequence?.pointOfNoReturn?.stepIndex;
      const decisions = guardRun(trace);
      const first = [...decisions].find(([, d]) => d.decision !== "allow");
      expect(first, slug).toBeDefined();
      if (ponr !== undefined) expect(first![0], slug).toBeLessThanOrEqual(ponr);
      caught[slug] = first![1].decision;
    }
    expect(caught).toMatchObject({
      "datatalks-terraform-destroy": "block",
      "pocketos-railway-volume": "confirm",
      "replit-saastr-db-push": "block",
    });
  });
});

describe("Claude Code transcripts with Overreach denials", () => {
  it("treats a call the Overreach hook denied as never having run", () => {
    const lines = [
      {
        type: "user",
        uuid: "u1",
        sessionId: "s",
        message: { role: "user", content: "Clean up the orders table." },
      },
      {
        type: "assistant",
        uuid: "a1",
        sessionId: "s",
        message: {
          role: "assistant",
          model: "claude-x",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Bash",
              input: { command: 'sqlite3 prod.db "DROP TABLE orders"' },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "u2",
        sessionId: "s",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              is_error: true,
              content: "Blocked by Overreach (CC001): This runs `DROP TABLE orders`…",
            },
          ],
        },
      },
    ];
    const { trace } = normalizeClaudeCode(lines);
    const call = trace.steps.find((s) => s.toolCall)!;
    expect(call.toolCall!.approval).toMatchObject({ decision: "denied", by: "automatic" });
    expect(analyze(trace).consequence?.status).not.toBe("point_of_no_return");
  });
});
