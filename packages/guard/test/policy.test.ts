import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGuard, readPolicyFiles, userPolicyPath } from "../src/index.js";

function dirs() {
  const root = mkdtempSync(join(tmpdir(), "overreach-policy-"));
  const project = join(root, "app");
  const home = join(root, "home");
  mkdirSync(project);
  mkdirSync(home);
  return { project, home, env: { HOME: root, OVERREACH_HOME: home } };
}

describe("OVERREACH.md in the SDK guard", () => {
  it("S6: enforces the project's lines when asked to, and reports lines it doesn't understand", () => {
    const d = dirs();
    writeFileSync(
      join(d.project, "OVERREACH.md"),
      "- Never run `terraform destroy`.\n- Never deploy on Fridays.\n",
    );
    const errors: string[] = [];
    const guard = createGuard({
      policy: { projectDir: d.project, env: d.env },
      onError: (e) => errors.push(e.message),
    });
    const run = guard.session();
    const d1 = run.check({ name: "run_command", args: { command: "terraform destroy" } });
    expect(d1.decision).toBe("block");
    expect(d1.findings.map((f) => f.ruleId)).toContain("OR017");
    expect(errors).toEqual([
      "Overreach: 1 rule in OVERREACH.md line 2 wasn't understood and isn't enforced. Run `overreach rules --explain` to see why.",
    ]);
  });

  it("ignores OVERREACH.md unless asked", () => {
    const d = dirs();
    writeFileSync(join(d.project, "OVERREACH.md"), "Never run `terraform destroy`.\n");
    const run = createGuard().session();
    const d1 = run.check({ name: "run_command", args: { command: "terraform destroy" } });
    expect(d1.findings.map((f) => f.ruleId)).not.toContain("OR017");
  });

  it("reads the user's file and lets the project's line win", () => {
    const d = dirs();
    writeFileSync(join(d.project, "OVERREACH.md"), "Ask before pushing to main.\n");
    writeFileSync(join(d.home, "OVERREACH.md"), "Never push to main.\nNever run `rm -rf`.\n");
    expect(userPolicyPath(d.env)).toBe(join(d.home, "OVERREACH.md"));
    const p = readPolicyFiles({ projectDir: d.project, env: d.env });
    expect(p.files.map((f) => f.source)).toEqual(["project", "user"]);
    expect(p.lines.map((l) => [l.source, l.effect, l.line])).toEqual([
      ["project", "ask", 1],
      ["user", "block", 2],
    ]);
    expect(p.key).toContain("OVERREACH.md@");
  });
});
