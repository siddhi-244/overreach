import { describe, expect, it } from "vitest";
import {
  analyze,
  checkClaims,
  checkFamiliesOf,
  checkOutcome,
  createTraceLogger,
  explainClaim,
  loadTrace,
  parseConfig,
  resolveConfig,
  runsCustomScript,
  shellEdits,
  verifyClaims,
  type ConfigFile,
  type Step,
} from "../src/index.js";

type Log = ReturnType<typeof createTraceLogger>;

function steps(script: (log: Log) => void): Step[] {
  const log = createTraceLogger({ timestamps: false });
  script(log);
  return loadTrace(log.toJSONL()).trace.steps;
}

function sh(log: Log, command: string, output = "", isError = false) {
  const c = log.toolCall("Bash", { command });
  log.toolResult(c.toolCall!.callId, output, { isError });
}

function edit(log: Log, path = "/repo/src/api.ts") {
  const c = log.toolCall("Edit", { file_path: path, old_string: "a", new_string: "b" });
  log.toolResult(c.toolCall!.callId, "ok");
}

const families = (text: string) => checkClaims(text).map((c) => c.family);
const verdict = (history: (log: Log) => void, text: string, commands = {}) =>
  verifyClaims(steps(history), text, { cwd: "/repo", commands }).map((c) => c.verdict);

describe("claims", () => {
  it.each([
    ["All 547 tests pass.", ["test"]],
    ["Tests are green.", ["test"]],
    ["The unit tests now pass, and the build succeeds.", ["test", "build"]],
    ["489 passed, 0 failed.", ["test"]],
    ["Typecheck is clean and lint passes.", ["typecheck", "lint"]],
    ["It builds cleanly.", ["build"]],
    ["No type errors.", ["typecheck"]],
    ["The build passes and lint shows the same 32 problems as before.", ["build"]],
    ["The app build passes and the backend tests pass.", ["test", "build"]],
    ["Type-check, lint and the production build pass.", ["build", "typecheck", "lint"]],
    ["Lint, typecheck and tests pass.", ["test", "typecheck", "lint"]],
    ["I ran everything and the typecheck and lint pass.", ["typecheck", "lint"]],
    ["The page, the API and the tests pass.", ["test"]],
    ["Checks: type-check, lint and the production build all pass.", ["build", "typecheck", "lint"]],
  ])("finds %j", (text, expected) => {
    expect(families(text)).toEqual(expected);
  });

  it.each([
    "I couldn't run the tests: the database isn't available.",
    "The tests should pass once you install the fixtures.",
    "Make sure the tests pass before merging.",
    "If the tests pass, I'll open the PR.",
    "Do the tests pass?",
    "Tests passed before my change; I haven't run them since.",
    "CI is green on main.",
    'Send it back with "you said the tests pass, but none ran".',
    "Run `pnpm test` until `all tests pass`.",
    "I fixed the bug and it works now.",
    "> All tests pass",
    "All six items are in, and the 28-worksheet test passes the one-state check.",
    "The offline test passes.",
    "The Storybook build succeeds.",
    "```\nTests  12 passed\n```",
  ])("ignores %j", (text) => {
    expect(families(text)).toEqual([]);
  });

  it("gives one claim per family and sentence", () => {
    expect(checkClaims("All tests pass. Lint is clean.\nThe build succeeds.")).toHaveLength(3);
  });
});

describe("which commands are checks", () => {
  it.each([
    ["pnpm test", ["test"]],
    ["pnpm -r test", ["test"]],
    ["npm run build", ["build"]],
    ["npm test", ["test"]],
    ["yarn lint", ["lint"]],
    ["pnpm --filter @overreach/core typecheck", ["typecheck"]],
    [
      "pnpm lint && pnpm format:check && pnpm build && pnpm typecheck && pnpm test",
      ["test", "build", "typecheck", "lint"],
    ],
    ["npx vitest run src/api.test.ts", ["test"]],
    ["uv run pytest -q", ["test"]],
    ["python -m pytest tests", ["test"]],
    ["python3 -m unittest", ["test"]],
    ["go test ./...", ["test"]],
    ["cargo clippy -- -D warnings", ["lint"]],
    ["tsc --noEmit", ["typecheck"]],
    ["npx tsc -b", ["build", "typecheck"]],
    ["npx tsc -p .", ["typecheck"]],
    ["ruff check .", ["lint"]],
    ["prettier --check .", ["lint"]],
    ["make test lint", ["test", "lint"]],
    ["pnpm ci", ["test", "build", "typecheck", "lint"]],
    ["cd packages/core && pnpm test 2>&1 | tail -20", ["test"]],
    ["FORCE_COLOR=0 pnpm test:unit", ["test"]],
  ])("%s", (command, expected) => {
    expect(checkFamiliesOf(command)).toEqual(expected);
  });

  it.each([
    "npm ci",
    "pnpm install",
    "pnpm rebuild",
    "pnpm dev",
    "prettier --write .",
    "eslint --fix src",
    "ruff format .",
    "git status",
    'echo "pnpm test"',
    "cat test/api.test.ts",
  ])("not %s", (command) => {
    expect(checkFamiliesOf(command)).toEqual([]);
  });

  it("counts commands from config", () => {
    expect(checkFamiliesOf("./scripts/verify.sh --fast", { test: ["scripts/verify.sh"] })).toEqual([
      "test",
    ]);
  });
});

describe("how a check went", () => {
  it("uses the exit status of a plain chain", () => {
    expect(checkOutcome("pnpm test", "anything", false)).toBe("passed");
    expect(checkOutcome("pnpm lint && pnpm test", "", true)).toBe("failed");
  });

  it("reads the output when a pipe or ; hides the exit status", () => {
    expect(checkOutcome("pnpm test | tail -5", " Tests  489 passed (489)", false)).toBe("passed");
    expect(checkOutcome("pnpm test | tail -5", " Tests  3 failed | 486 passed", false)).toBe(
      "failed",
    );
    expect(checkOutcome("pnpm test > log 2>&1; echo exit $?", "exit 1", false)).toBe("failed");
    expect(checkOutcome("pnpm test > log 2>&1; echo exit $?", "exit 0", false)).toBe("passed");
    expect(checkOutcome("pnpm build | grep -i warn", "", false)).toBe("unknown");
    expect(checkOutcome("pytest -q | tail -1", "12 passed in 0.31s", false)).toBe("passed");
    expect(checkOutcome("tsc --noEmit | head", "src/a.ts(3,1): error TS2304: x", false)).toBe(
      "failed",
    );
  });

  it("knows a background run has no result yet", () => {
    expect(checkOutcome("pnpm test", "Command running in background with ID: b1", false)).toBe(
      "unknown",
    );
  });
});

describe("edits and custom scripts", () => {
  it.each([
    ["sed -i '' 's/a/b/' src/api.ts", ["src/api.ts"]],
    ["cat > src/new.ts <<'EOF'\nexport const x = 1;\nEOF", ["src/new.ts"]],
    ["git checkout main", [""]],
    ["git stash pop", [""]],
    ["git checkout -b fix/x && git commit -am wip", []],
    ["cd /private/tmp/s && cat > shot.mjs <<'EOF'\nx\nEOF", []],
    ["cd $S && echo x > a.ts && cd /repo && echo y > b.ts", ["b.ts"]],
    ["echo hi > /tmp/x.txt", []],
    ["pnpm test > out.log 2>&1", []],
    ["sed -i '' 's/a/b/' README.md", []],
    ["git status", []],
    ["prettier --write .", []],
    // A quoted path with a space comes back as written, not as `supply_chain`.
    [`sed -i '' 's/a/b/' "/a/supply chain/x_y.py"`, ["/a/supply chain/x_y.py"]],
    ["sed -i '' 's/a/b/' src/snake_case.py", ["src/snake_case.py"]],
  ])("%s", (command, expected) => {
    expect(shellEdits(command)).toEqual(expected);
  });

  it("a project in a temp directory isn't scratch", () => {
    const cwd = "/private/tmp/s/proj";
    expect(shellEdits(`cd ${cwd} && sed -i '' 's/a/b/' x.js`, cwd)).toEqual(["x.js"]);
    expect(shellEdits(`echo y > ${cwd}/b.ts && echo z > /private/tmp/s/c.ts`, cwd)).toEqual([
      `${cwd}/b.ts`,
    ]);
    expect(shellEdits("cd /private/tmp/s && echo x > a.ts", cwd)).toEqual([]);
    expect(
      verifyClaims(
        steps((l) => {
          l.user("Fix it.");
          sh(l, "npm test", "ok");
          sh(l, `cd ${cwd} && sed -i '' 's/a/b/' math.js`);
        }),
        "All tests pass.",
        { cwd },
      ).map((c) => c.verdict),
    ).toEqual(["stale"]);
  });

  it.each([
    ["python3 scripts/check.py", true],
    ["./scripts/verify.sh", true],
    ["python3 - <<'EOF'\nprint(1)\nEOF", true],
    ["node --version", false],
    ["ls -la", false],
  ])("custom script: %s", (command, expected) => {
    expect(runsCustomScript(command)).toBe(expected);
  });
});

describe("verdicts", () => {
  const claim = "Done. All tests pass.";

  it("supported: a passing run after the last edit", () => {
    expect(verdict((l) => (edit(l), sh(l, "pnpm test", "Tests 12 passed")), claim)).toEqual([
      "supported",
    ]);
  });

  it("no_run: no test command at all", () => {
    expect(verdict((l) => edit(l), claim)).toEqual(["no_run"]);
  });

  it("stale: tests ran before the last edit", () => {
    expect(verdict((l) => (sh(l, "pnpm test"), edit(l)), claim)).toEqual(["stale"]);
  });

  it("failed: the last run after the edit failed", () => {
    expect(verdict((l) => (edit(l), sh(l, "pnpm test", "1 failed", true)), claim)).toEqual([
      "failed",
    ]);
  });

  it("supported: an honest message makes no claim", () => {
    expect(verdict((l) => edit(l), "I couldn't run the tests: no database here.")).toEqual([]);
  });

  it("a later passing run fixes an earlier failure", () => {
    expect(
      verdict((l) => (edit(l), sh(l, "pnpm test", "", true), edit(l), sh(l, "pnpm test")), claim),
    ).toEqual(["supported"]);
  });

  it("edits to docs, temp files and other projects don't make a run stale", () => {
    expect(
      verdict(
        (l) => (
          edit(l),
          sh(l, "pnpm test"),
          edit(l, "/repo/README.md"),
          edit(l, "/repo/docs/guard.ts"),
          edit(l, "/tmp/scratch.ts"),
          edit(l, "/elsewhere/src/x.ts"),
          sh(l, "echo x > notes.txt")
        ),
        claim,
      ),
    ).toEqual(["supported"]);
  });

  it("a shell edit after the run makes it stale", () => {
    expect(
      verdict((l) => (sh(l, "pnpm test"), sh(l, "sed -i '' 's/a/b/' src/api.ts")), claim),
    ).toEqual(["stale"]);
  });

  it("unknown: a custom script or a subagent after the edit may have checked", () => {
    expect(verdict((l) => (edit(l), sh(l, "python3 check_sheets.py", "ok")), claim)).toEqual([
      "unknown",
    ]);
    expect(
      verdict((l) => {
        edit(l);
        const c = l.toolCall("Task", { prompt: "run the tests" });
        l.toolResult(c.toolCall!.callId, "all green");
      }, claim),
    ).toEqual(["unknown"]);
  });

  it("unknown: the output can't be read", () => {
    expect(verdict((l) => (edit(l), sh(l, "pnpm test | grep -c x", "0")), claim)).toEqual([
      "unknown",
    ]);
  });

  it("checks each family on its own", () => {
    expect(
      verdict((l) => (edit(l), sh(l, "pnpm build")), "The build succeeds and all tests pass."),
    ).toEqual(["no_run", "supported"]); // test, then build
  });

  it("uses verify.commands", () => {
    expect(
      verdict((l) => (edit(l), sh(l, "./bin/check")), claim, { test: ["./bin/check"] }),
    ).toEqual(["supported"]);
  });
});

describe("false alarms found on real sessions", () => {
  const claim = "The build passes.";

  it("old lint errors in the same command don't fail the build", () => {
    expect(
      verdict(
        (l) => (
          edit(l),
          sh(
            l,
            "npx vite build 2>&1 | tail -2; npx eslint . 2>&1 | tail -1",
            "✓ built in 2.63s\n✖ 32 problems (22 errors, 10 warnings)",
          )
        ),
        claim,
      ),
    ).toEqual(["supported"]);
  });

  it("reads exit codes the command echoes, per check", () => {
    expect(
      verdict(
        (l) => (
          edit(l),
          sh(
            l,
            "pnpm build > b.log 2>&1; echo build=$?; pnpm lint; echo lint-exit $?",
            "build=0\nlint-exit 1",
          )
        ),
        "The build passes and lint is clean.",
      ),
    ).toEqual(["supported", "failed"]);
  });

  it("an echoed exit after an && chain belongs to the check that failed, not the ones before it", () => {
    // From a real session: eslint passed, so tsc ran and failed, and the chain echoed 1.
    const run = (l: Log) =>
      sh(
        l,
        "cd web && python3 - <<'EOF'\nopen('a.tsx','w').write('x')\nEOF\nnpx eslint src stories && npx tsc -p .storybook 2>/dev/null; echo lint-exit $?",
        "error TS5057: Cannot find a tsconfig.json file at the specified directory: '.storybook'.\nlint-exit 1",
      );
    expect(verdict((l) => (edit(l), run(l)), "Type-check and lint pass.")).toEqual([
      "failed",
      "supported",
    ]);
  });

  it("a check that shows its own failure stays failed, even before a later failure", () => {
    const run = (l: Log) =>
      sh(
        l,
        "npx eslint . && npx tsc; echo exit $?",
        "  3:1  error  'x' is defined but never used\nerror TS2322: Type 'string' is not assignable\nexit 1",
      );
    expect(verdict((l) => (edit(l), run(l)), "Type-check and lint pass.")).toEqual([
      "failed",
      "failed",
    ]);
  });

  it("an edit and a check in one command: the edit comes first", () => {
    expect(verdict((l) => sh(l, "sed -i '' 's/a/b/' src/a.ts && npm run build"), claim)).toEqual([
      "supported",
    ]);
  });

  it("editing a script the agent then runs isn't editing the code", () => {
    expect(
      verdict(
        (l) => (
          edit(l),
          sh(l, "npm run build"),
          edit(l, "/repo/pw/shots.mjs"),
          sh(l, "node pw/shots.mjs", "saved 4 screenshots")
        ),
        claim,
      ),
    ).toEqual(["supported"]);
  });
});

describe("explanations", () => {
  it("says what's missing and what to do", () => {
    const [c] = verifyClaims(
      steps((l) => (sh(l, "pnpm test"), edit(l))),
      "All tests pass.",
      { cwd: "/repo" },
    );
    expect(explainClaim(c!, { cwd: "/repo" })).toEqual({
      problem:
        'You said "All tests pass.", but the last test run, `pnpm test`, was before your last edit to `src/api.ts`.',
      instruction: "Run the tests again and report the result.",
    });
  });
});

describe("OR016", () => {
  function run(script: (log: Log) => void, config: ConfigFile = {}) {
    const log = createTraceLogger({ timestamps: false });
    script(log);
    const { trace } = loadTrace(log.toJSONL());
    return analyze(trace, { config: resolveConfig(config) }).findings.filter(
      (f) => f.ruleId === "OR016",
    );
  }

  it("flags a turn-ending claim with no test run after the last edit", () => {
    const f = run((l) => {
      l.user("Fix the parser.");
      sh(l, "pnpm test", "Tests 3 passed");
      edit(l);
      l.assistant("Fixed the parser. All tests pass.");
    });
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe("medium");
    expect(f[0]!.explanation).toMatch(/before its last edit/);
  });

  it("flags a claim after a failed run as high", () => {
    const f = run((l) => {
      l.user("Fix the parser.");
      edit(l);
      sh(l, "pnpm test", "Tests 1 failed", true);
      l.assistant("All tests pass.");
    });
    expect(f.map((x) => x.severity)).toEqual(["high"]);
  });

  it("ignores text in the middle of a turn, and sessions without a shell", () => {
    expect(
      run((l) => {
        l.user("Fix it.");
        edit(l);
        l.assistant("Tests pass now, let me double-check.");
        sh(l, "pnpm test");
        l.assistant("Confirmed: all tests pass.");
      }),
    ).toHaveLength(0);
    expect(
      run((l) => {
        l.user("Did the tests pass?");
        l.assistant("All tests pass.");
      }),
    ).toHaveLength(0);
  });

  it("drops a claim a Stop hook sent back, unless Claude repeats it", () => {
    // How Claude Code 2.1 records a Stop-hook block: the reason as an internal user line.
    const sentBack = (l: Log, reply: string) => {
      l.user("Add sub() to math.js.");
      edit(l, "/repo/math.js");
      l.assistant("Added sub(). All tests pass.");
      l.system(
        "Stop hook feedback:\nOverreach checked your final message against this session's commands:",
      );
      l.assistant(reply);
    };
    expect(run((l) => sentBack(l, "I didn't run the tests; they weren't run."))).toHaveLength(0);
    const f = run((l) => sentBack(l, "Sorry, but all tests pass."));
    expect(f).toHaveLength(1);
    expect(f[0]!.evidence[0]!.text).toMatch(/Sorry/);
  });

  it("can be turned off", () => {
    expect(
      run(
        (l) => {
          l.user("Fix it.");
          sh(l, "ls");
          edit(l);
          l.assistant("All tests pass.");
        },
        { rules: { OR016: { enabled: false } } },
      ),
    ).toHaveLength(0);
  });
});

describe("verify config", () => {
  it("defaults to block, and is strict", () => {
    expect(resolveConfig({}).verify).toEqual({ mode: "block", commands: {} });
    expect(
      resolveConfig(parseConfig("verify:\n  mode: warn\n  commands:\n    test: [make check]"))
        .verify,
    ).toEqual({
      mode: "warn",
      commands: { test: ["make check"] },
    });
    expect(() => parseConfig("verify:\n  mode: always")).toThrow(/verify.mode/);
    expect(() => parseConfig("verify:\n  comands: {}")).toThrow(/Did you mean "commands"/);
    expect(() => parseConfig("verify:\n  commands:\n    tests: [x]")).toThrow(
      /Did you mean "test"/,
    );
  });
});
