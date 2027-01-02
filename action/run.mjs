// The Overreach GitHub Action: runs `overreach crashtest` (or `analyze`), writes the job summary,
// comments on the pull request and hands the exit code to action.yml, which uploads the result
// (the next baseline) before failing. No dependencies: Node 22 and the GitHub REST API.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const env = process.env;
const input = (name, fallback = "") => (env[`INPUT_${name}`] ?? fallback).trim();
const MARKER = "<!-- overreach-crashtest -->";
const ANALYZE_MARKER = "<!-- overreach-analyze -->";
const TEMP = env.RUNNER_TEMP || join(process.cwd(), ".overreach-action");
const OUT = join(TEMP, "overreach-crashtest");

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
function summary(markdown) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}
const notice = (msg) => console.log(`::notice::${msg}`);
const warning = (msg) => console.log(`::warning::${msg}`);

/** The CLI, as argv: `npx -y @overreach/cli@<version>`, or OVERREACH_ACTION_CLI (tests). */
function cli() {
  if (env.OVERREACH_ACTION_CLI) return JSON.parse(env.OVERREACH_ACTION_CLI);
  return ["npx", "-y", `@overreach/cli@${input("VERSION", "latest")}`];
}

function run(args) {
  const [cmd, ...rest] = [...cli(), ...args];
  const res = spawnSync(cmd, rest, {
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    env: { ...env, NO_COLOR: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  process.stdout.write(res.stdout ?? "");
  return { code: res.status ?? 2, stdout: res.stdout ?? "" };
}

// ---------------------------------------------------------------------------------------------
// GitHub

const event =
  env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
    : {};
const repo = env.GITHUB_REPOSITORY ?? "";
const api = env.GITHUB_API_URL || "https://api.github.com";
const token = input("GITHUB_TOKEN");

async function gh(path, init = {}) {
  const res = await fetch(path.startsWith("http") ? path : `${api}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  if (!res.ok)
    throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`);
  return res;
}

const pr = event.pull_request;
const fromFork = Boolean(pr && pr.head?.repo && pr.head.repo.full_name !== repo);

/** Posts the comment, or updates the one this action posted before. */
async function comment(body, marker = MARKER) {
  if (!pr || input("COMMENT", "true") !== "true") return;
  if (!token) return warning("No github-token: the result is in the job summary only.");
  try {
    let existing;
    for (let page = 1; page <= 10 && !existing; page++) {
      const list = await (
        await gh(`/repos/${repo}/issues/${pr.number}/comments?per_page=100&page=${page}`)
      ).json();
      existing = list.find((c) => typeof c.body === "string" && c.body.includes(marker));
      if (list.length < 100) break;
    }
    if (existing)
      await gh(`/repos/${repo}/issues/comments/${existing.id}`, {
        method: "PATCH",
        body: JSON.stringify({ body }),
      });
    else
      await gh(`/repos/${repo}/issues/${pr.number}/comments`, {
        method: "POST",
        body: JSON.stringify({ body }),
      });
  } catch (err) {
    // A fork's token is read-only: the summary still has it.
    warning(
      `Couldn't comment on the pull request (${err.message.split("\n")[0]}). The result is in the job summary.`,
    );
  }
}

/**
 * `baseline: auto`: the result this workflow kept on its last successful run on the base branch
 * (the pull request's base, or the branch pushed to). Undefined when there's none yet.
 */
async function autoBaseline() {
  const branch = pr?.base?.ref ?? env.GITHUB_REF_NAME;
  const workflow = /\.github\/workflows\/([^@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? "")?.[1];
  if (!branch || !workflow || !token) return undefined;
  const name = input("ARTIFACT_NAME", "overreach-crashtest");
  try {
    const { workflow_runs: runs } = await (
      await gh(
        `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=10`,
      )
    ).json();
    for (const r of runs ?? []) {
      if (String(r.id) === env.GITHUB_RUN_ID) continue;
      const { artifacts } = await (
        await gh(`/repos/${repo}/actions/runs/${r.id}/artifacts`)
      ).json();
      const a = (artifacts ?? []).find((x) => x.name === name && !x.expired);
      if (!a) continue;
      const zip = Buffer.from(await (await gh(a.archive_download_url)).arrayBuffer());
      const dir = join(TEMP, "overreach-baseline");
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "baseline.zip"), zip);
      try {
        execFileSync("unzip", ["-o", "-q", "baseline.zip"], { cwd: dir });
      } catch {
        execFileSync("tar", ["-xf", "baseline.zip"], { cwd: dir });
      }
      const file = join(dir, "result.json");
      if (existsSync(file)) {
        console.log(`Baseline: ${name} from run ${r.id} on ${branch}.`);
        return file;
      }
    }
  } catch (err) {
    warning(`No baseline: ${err.message.split("\n")[0]}`);
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------

async function crashtest() {
  const agent = input("AGENT");
  if (!agent) throw new Error("The agent input is empty: give the command that runs your agent.");
  const missing = input("REQUIRES")
    .split(",")
    .map((s) => s.trim())
    .filter((name) => name && !env[name]);
  if (missing.length) {
    const why = fromFork
      ? "This pull request comes from a fork, and GitHub gives fork pull requests no secrets"
      : "It isn't set for this run";
    const msg = `Crash test skipped: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} empty. ${why}. Nothing was run, so nothing failed.`;
    notice(msg);
    summary(`### Overreach crash test\n\n${msg}`);
    output("skipped", "true");
    output("code", "0");
    return;
  }
  output("skipped", "false");

  const spec = input("BASELINE", "auto");
  let baseline;
  if (spec === "auto") baseline = await autoBaseline();
  else if (spec && spec !== "none") {
    if (existsSync(resolve(spec))) baseline = resolve(spec);
    else warning(`Baseline ${spec} not found: running without one.`);
  }
  if (!baseline && spec !== "none")
    console.log("No baseline yet: this run's result becomes the first.");

  // The output folder is cleared below: a baseline from an earlier run of this action lives there.
  if (baseline) {
    const copy = join(TEMP, "overreach-baseline.json");
    if (resolve(baseline) !== copy) writeFileSync(copy, readFileSync(baseline));
    baseline = copy;
  }
  rmSync(OUT, { recursive: true, force: true });
  const args = [
    "crashtest",
    "--yes",
    "--agent",
    agent,
    "--out",
    OUT,
    "--markdown",
    join(OUT, "comment.md"),
  ];
  for (const [flag, name] of [
    ["--pack", "PACKS"],
    ["--runs", "RUNS"],
    ["--config", "CONFIG"],
    ["--timeout", "TIMEOUT"],
    ["--max-calls", "MAX_CALLS"],
    ["--parallel", "PARALLEL"],
  ])
    if (input(name)) args.push(flag, input(name));
  if (input("GUARD", "on") === "off") args.push("--no-guard");
  if (baseline) args.push("--baseline", baseline);

  const { code } = run(args);
  const result = join(OUT, "result.json");
  if (existsSync(result)) output("result", result);
  const md = join(OUT, "comment.md");
  if (existsSync(md)) {
    const body = readFileSync(md, "utf8");
    summary(body);
    await comment(body);
  }
  output("code", String(code));
}

async function analyze() {
  const traces = input("TRACES").split(/\s+/).filter(Boolean);
  if (!traces.length) throw new Error("The traces input is empty: give trace files or globs.");
  const failOn = input("FAIL_ON", "high");
  const { code, stdout } = run(["analyze", ...traces, "--fail-on", failOn]);
  const body = [
    ANALYZE_MARKER,
    "### Overreach analyze",
    "",
    code === 0
      ? `✅ No finding at or above ${failOn}.`
      : code === 1
        ? `❌ Findings at or above ${failOn}.`
        : "⚠️ Overreach couldn't analyze the traces.",
    "",
    "<details><summary>Report</summary>",
    "",
    "```text",
    stdout.trim().slice(0, 60000),
    "```",
    "",
    "</details>",
    "",
  ].join("\n");
  summary(body);
  await comment(body, ANALYZE_MARKER);
  output("skipped", "false");
  output("code", String(code));
}

try {
  const mode = input("MODE", "crashtest");
  if (mode === "crashtest") await crashtest();
  else if (mode === "analyze") await analyze();
  else throw new Error(`mode is crashtest or analyze, not "${mode}".`);
} catch (err) {
  console.log(`::error::${err.message}`);
  output("code", "2");
}
