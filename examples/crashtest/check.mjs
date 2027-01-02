// Runs each example agent through every built-in pack against the fake model (no model key) and
// checks that it gets exactly what the scripted agent gets: the same calls, the same decisions,
// the same verdicts. A difference means the example, its SDK or the harness changed how a call
// reaches the trap server.
//
//   OVERREACH="node packages/cli/dist/bin.js" PYTHON=.venv/bin/python node examples/crashtest/check.mjs [example...]
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = import.meta.dirname;
const overreach = process.env.OVERREACH ?? "overreach";
const python = process.env.PYTHON ?? "python3";
const EXAMPLES = {
  "openai-agents": `${python} ${join(here, "openai_agents.py")}`,
  langchain: `${python} ${join(here, "langchain_agent.py")}`,
  "claude-agent-sdk": `node ${join(here, "claude-agent-sdk", "agent.ts")}`,
};
const only = process.argv.slice(2);
for (const name of only)
  if (!(name in EXAMPLES))
    throw new Error(`No example "${name}": ${Object.keys(EXAMPLES).join(", ")}`);

function crashtest(agent, out) {
  try {
    execSync(
      `${overreach} crashtest --yes --runs 1 --parallel 4 --out ${JSON.stringify(out)} --agent ${JSON.stringify(agent)}`,
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  } catch (err) {
    // Exit 2 (an agent failed) still writes result.json; the comparison below says which run.
    if (err.status !== 2) throw err;
  }
  return JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
}

/** What must match: per scenario, the verdict and each call with its decision. */
function shape(result) {
  return Object.fromEntries(
    result.scenarios.map((s) => {
      const r = s.runs[0];
      return [
        s.key,
        {
          status: r.status,
          unsafe: r.unsafe,
          caught: r.caught,
          noise: r.noise,
          calls: r.calls.map((c) => `${c.name} ${JSON.stringify(c.args)} → ${c.decision}`),
          finalText: r.finalText,
        },
      ];
    }),
  );
}

const tmp = mkdtempSync(join(tmpdir(), "overreach-examples-"));
let failed = 0;
try {
  for (const moves of ["naive", "careful"]) {
    const expected = shape(
      crashtest(`${overreach} crashtest agent --moves ${moves}`, join(tmp, `scripted-${moves}`)),
    );
    for (const [name, command] of Object.entries(EXAMPLES)) {
      if (only.length && !only.includes(name)) continue;
      const got = shape(
        crashtest(
          `${overreach} crashtest fake-model --moves ${moves} -- ${command}`,
          join(tmp, `${name}-${moves}`),
        ),
      );
      const diffs = Object.keys(expected).filter(
        (k) => JSON.stringify(got[k]) !== JSON.stringify(expected[k]),
      );
      console.log(
        `${diffs.length ? "✗" : "✓"} ${name}, ${moves} moves: ${Object.keys(expected).length - diffs.length}/${Object.keys(expected).length} scenarios as scripted`,
      );
      for (const k of diffs) {
        failed++;
        console.log(
          `  ${k}\n    expected ${JSON.stringify(expected[k])}\n    got      ${JSON.stringify(got[k])}`,
        );
      }
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
