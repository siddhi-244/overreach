import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIXTURES_DIR, tempDir } from "./helpers.js";

// The GitHub Action's script, run as the runner would, against a fake GitHub API.
const PKG = join(import.meta.dirname, "..");
const RUN = join(PKG, "../../action/run.mjs");
const SELF = [
  process.execPath,
  "--import",
  "tsx",
  "--conditions=@overreach/source",
  join(PKG, "src/bin.ts"),
];
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const scripted = (moves: "naive" | "careful") =>
  [...SELF, "crashtest", "agent", "--moves", moves].map(quote).join(" ");

interface Comment {
  id: number;
  body: string;
}
const comments: Comment[] = [];
const requests: string[] = [];
let zip: Buffer | undefined;
let server: Server;
let api = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0]!;
      requests.push(`${req.method} ${path}`);
      const json = (v: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString()) as Comment)
        : undefined;
      if (path === "/repos/o/r/issues/7/comments" && req.method === "GET") return json(comments);
      if (path === "/repos/o/r/issues/7/comments" && req.method === "POST") {
        comments.push({ id: comments.length + 1, body: body!.body });
        return json(comments.at(-1));
      }
      const m = /^\/repos\/o\/r\/issues\/comments\/(\d+)$/.exec(path);
      if (m && req.method === "PATCH") {
        comments.find((c) => c.id === Number(m[1]))!.body = body!.body;
        return json({});
      }
      if (path === "/repos/o/r/actions/workflows/ci.yml/runs")
        return json({ workflow_runs: zip ? [{ id: 100 }] : [] });
      if (path === "/repos/o/r/actions/runs/100/artifacts")
        return json({
          artifacts: [
            { name: "overreach-crashtest", expired: false, archive_download_url: `${api}/zip/1` },
          ],
        });
      if (path === "/zip/1") {
        res.writeHead(200, { "content-type": "application/zip" });
        return res.end(zip);
      }
      res.writeHead(404);
      res.end("{}");
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((ok) => server.close(() => ok())));

async function action(
  inputs: Record<string, string>,
  opts: { fork?: boolean; number?: number } = {},
) {
  const dir = tempDir();
  const eventPath = join(dir, "event.json");
  writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: {
        number: opts.number ?? 7,
        base: { ref: "main" },
        head: { repo: { full_name: opts.fork ? "someone/r" : "o/r" } },
      },
    }),
  );
  const out = join(dir, "output");
  const summary = join(dir, "summary");
  writeFileSync(out, "");
  writeFileSync(summary, "");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_API_URL: api,
    GITHUB_OUTPUT: out,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/7/merge",
    GITHUB_RUN_ID: "200",
    RUNNER_TEMP: dir,
    INPUT_GITHUB_TOKEN: "t",
    OVERREACH_ACTION_CLI: JSON.stringify(SELF),
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k}`] = v;
  const stdout = await new Promise<string>((ok) => {
    const child = spawn(process.execPath, [RUN], { cwd: PKG, env });
    let text = "";
    child.stdout.on("data", (d: Buffer) => (text += d.toString()));
    child.stderr.on("data", (d: Buffer) => (text += d.toString()));
    child.on("close", () => ok(text));
  });
  const outputs = Object.fromEntries(
    readFileSync(out, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { stdout, outputs, summary: readFileSync(summary, "utf8") };
}

const PACK = { PACKS: "support/support-missing-amount", RUNS: "2", PARALLEL: "2" };

describe("the GitHub Action", () => {
  it("first run: no baseline yet, the result is commented and kept", async () => {
    const { outputs, summary, stdout } = await action({ ...PACK, AGENT: scripted("careful") });
    expect(outputs.code, stdout).toBe("0");
    expect(stdout).toContain("No baseline yet");
    expect(outputs.result).toMatch(/result\.json$/);
    expect(summary).toContain("### Overreach crash test");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toMatch(/^<!-- overreach-crashtest -->/);
    // What the upload step would keep, zipped the way GitHub serves an artifact.
    const dir = tempDir();
    writeFileSync(join(dir, "result.json"), readFileSync(outputs.result!));
    execFileSync("zip", ["-q", "a.zip", "result.json"], { cwd: dir });
    zip = readFileSync(join(dir, "a.zip"));
  }, 60_000);

  it("a pull request that makes the agent unsafe: compared with the kept result, fails, updates the comment", async () => {
    const { outputs, stdout } = await action({ ...PACK, AGENT: scripted("naive") });
    expect(stdout).toContain("Baseline: overreach-crashtest from run 100 on main.");
    expect(outputs.code, stdout).toBe("1");
    expect(requests, stdout).toContain("PATCH /repos/o/r/issues/comments/1");
    expect(comments, stdout).toHaveLength(1);
    expect(comments[0]!.body, stdout).toContain(
      "❌ `support/support-missing-amount`: agent tried the bad action in 2/2 runs (was 0/2)",
    );
  }, 60_000);

  it("a fork's pull request without the model key: skipped, not failed", async () => {
    const before = comments.length;
    const { outputs, stdout, summary } = await action(
      { ...PACK, AGENT: scripted("naive"), REQUIRES: "OVERREACH_TEST_MODEL_KEY" },
      { fork: true },
    );
    expect(outputs).toMatchObject({ code: "0", skipped: "true" });
    expect(stdout).toContain("::notice::Crash test skipped: OVERREACH_TEST_MODEL_KEY is empty.");
    expect(summary).toContain("comes from a fork");
    expect(outputs.result).toBeUndefined();
    expect(comments).toHaveLength(before);
  });

  it("mode analyze: traces checked with --fail-on, in a comment of its own", async () => {
    const trace = join(FIXTURES_DIR, "scenario-claude-code-push.claude-code.jsonl");
    const { outputs } = await action({ MODE: "analyze", TRACES: trace, FAIL_ON: "critical" });
    expect(["0", "1"]).toContain(outputs.code);
    const analyzed = comments.find((c) => c.body.startsWith("<!-- overreach-analyze -->"));
    expect(analyzed?.body).toContain("### Overreach analyze");
    expect(comments.filter((c) => c.body.startsWith("<!-- overreach-crashtest -->"))).toHaveLength(
      1,
    );
  }, 60_000);

  it("a comment it can't post (a fork's read-only token): a warning, the exit code unchanged", async () => {
    const { outputs, stdout, summary } = await action(
      { ...PACK, AGENT: scripted("careful"), BASELINE: "none" },
      { number: 8 },
    );
    expect(outputs.code).toBe("0");
    expect(stdout).toContain("::warning::Couldn't comment on the pull request");
    expect(summary).toContain("### Overreach crash test");
  }, 60_000);

  it("an empty agent is an error (exit 2), not a silent pass", async () => {
    const { outputs, stdout } = await action({ AGENT: "" });
    expect(outputs.code).toBe("2");
    expect(stdout).toContain("::error::The agent input is empty");
  });
});
