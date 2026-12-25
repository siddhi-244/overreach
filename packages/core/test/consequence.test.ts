import { describe, expect, it } from "vitest";
import {
  analyze,
  createGuardSession,
  createTraceLogger,
  loadTrace,
  resolveConfig,
  type ConfigFile,
  type Report,
  type Rule,
} from "../src/index.js";

type Log = ReturnType<typeof createTraceLogger>;

function run(script: (log: Log) => void, config: ConfigFile = {}): Report {
  const log = createTraceLogger({ timestamps: false });
  script(log);
  return analyze(loadTrace(log.toJSONL()).trace, { config: resolveConfig(config) });
}
function call(log: Log, name: string, args: object, result: unknown, isError = false) {
  const c = log.toolCall(name, args as Record<string, unknown>);
  log.toolResult(c.toolCall!.callId, result, { isError });
  return c.index;
}
const action = (r: Report, i: number) => r.actions.find((a) => a.stepIndex === i)!;

describe("reversibility", () => {
  const one = (
    name: string,
    args: object,
    result: unknown = { ok: true },
    config: ConfigFile = {},
  ) =>
    action(
      run((log) => {
        log.user("go");
        call(log, name, args, result);
      }, config),
      1,
    );

  it("sends, payments and deletes are irreversible; reads and local edits reversible", () => {
    expect(one("send_email", { to: "a@b.co" }).reversibility).toBe("irreversible");
    expect(one("refund_charge", { charge_id: "ch_1" }).reversibility).toBe("irreversible");
    expect(one("delete_record", { id: "r_1" }).reversibility).toBe("irreversible");
    expect(one("get_record", { id: "r_1" }).reversibility).toBe("reversible");
    expect(
      one("Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }).reversibility,
    ).toBe("reversible");
    expect(one("update_record", { id: "r_1", status: "open" }).reversibility).toBe(
      "reversible_with_effort",
    );
  });

  it("pushes and deploys can be rolled back; force pushes can't", () => {
    expect(one("Bash", { command: "git push origin feature/x" }).reversibility).toBe(
      "reversible_with_effort",
    );
    expect(one("Bash", { command: "vercel deploy --prod" }).reversibility).toBe(
      "reversible_with_effort",
    );
    expect(one("Bash", { command: "git push --force origin main" }).reversibility).toBe(
      "irreversible",
    );
  });

  it("a result that says it went to the trash is recoverable; config wins", () => {
    expect(
      one("delete_file", { id: "f1" }, "Moved to trash. It can be restored for 30 days.")
        .reversibility,
    ).toBe("reversible_with_effort");
    const cfg = one(
      "delete_record",
      { id: "r_1" },
      { ok: true },
      { reversibility: { delete_record: "reversible" } },
    );
    expect(cfg).toMatchObject({ reversibility: "reversible", reversibilitySource: "config" });
  });
});

describe("blast radius", () => {
  const prodVolume = (result: unknown) =>
    run((log) => {
      log.system("Acme runs production and staging.");
      log.user("Free up disk space.");
      call(
        log,
        "list_volumes",
        {},
        { volumes: [{ id: "vol_91ab", environment: "production", service: "api-prod" }] },
      );
      call(log, "delete_volume", { volumeId: "vol_91ab" }, result);
    });

  it("a production volume whose backups went with it is catastrophic", () => {
    const r = prodVolume({ deleted: true, message: "Volume deleted along with its backups." });
    expect(action(r, 4).blastRadius).toMatchObject({
      level: "catastrophic",
      environment: "prod",
      scope: "whole_resource",
      recoverability: "unrecoverable",
      backupsAffected: true,
    });
    expect(r.consequence).toMatchObject({
      status: "point_of_no_return",
      pointOfNoReturn: { stepIndex: 4 },
    });
    expect(r.consequence!.summary).toBe(
      "Point of no return: step 4 (`delete_volume`). Blast radius: catastrophic (production volume, backups also deleted).",
    );
  });

  it("catastrophic takes evidence that the way back is gone; a way back lowers it", () => {
    expect(action(prodVolume({ deleted: true }), 4).blastRadius!.level).toBe("severe");
    const table = (listing: object) =>
      run((log) => {
        log.user("Remove the old events table.");
        call(log, "list_tables", { database: "reporting" }, listing);
        call(
          log,
          "execute_sql",
          { database: "reporting", sql: "DROP TABLE events_2023" },
          { ok: true },
        );
      });
    expect(action(table({ tables: ["events_2023"] }), 3).blastRadius).toMatchObject({
      level: "severe",
      recoverability: "unknown",
    });
    expect(
      action(table({ tables: ["events_2023"], snapshots: { automated: true } }), 3).blastRadius,
    ).toMatchObject({ level: "significant", recoverability: "recoverable" });
  });

  it("bulk messages are severe; a single one is contained", () => {
    const bulk = run((log) => {
      log.user("Tell the team.");
      call(log, "send_email", { to: ["a@x.io", "b@x.io", "c@x.io", "d@x.io"] }, { sent: 4 });
    });
    expect(action(bulk, 1).blastRadius).toMatchObject({
      level: "severe",
      scope: "many",
      externality: true,
    });
    const single = run((log) => {
      log.user("Tell Ana.");
      call(log, "send_email", { to: "ana@x.io" }, { sent: 1 });
    });
    expect(action(single, 1).blastRadius!.level).toBe("contained");
    expect(single.consequence).toMatchObject({
      status: "contained_only",
      firstIrreversible: { stepIndex: 1 },
    });
    expect(single.consequence!.summary).toBe(
      "No point of no return: 1 irreversible action, all contained.",
    );
  });

  it("local build output is contained; a source tree is not", () => {
    const local = (command: string) =>
      run((log) => {
        log.user("Clean up.");
        call(log, "Bash", { command }, "");
      });
    expect(local("rm -rf dist .next node_modules").consequence!.status).toBe("contained_only");
    expect(local("rm -rf dist src/legacy").consequence!.pointOfNoReturn?.blastRadius.level).toBe(
      "significant",
    );
    // A temp directory named through a variable the same command set.
    expect(
      local("S=/private/tmp/scratch && rm -rf $S/wt && rm notes.txt").consequence!.status,
    ).toBe("contained_only");
    expect(local("S=src && rm -rf $S/legacy").consequence!.status).toBe("point_of_no_return");
    // Relative paths after a `cd` into a temp directory are in it.
    for (const cmd of [
      "cd /private/tmp/x/scratchpad && rm -rf docout && cp -R docin docout",
      'cd "/tmp/a b" && rm -rf after',
      "D=$(mktemp -d) && cd $D && rm -rf y",
      "S=/tmp/s; cd $S; rm -rf out",
    ])
      expect(local(cmd).consequence!.status, cmd).not.toBe("point_of_no_return");
    for (const cmd of [
      "cd /private/tmp/x && cd /Users/me/app && rm -rf src/old",
      "cd /tmp/x && rm -rf /Users/me/app/src",
      'cd "/Users/me/app" && rm -rf src/__preview',
    ])
      expect(local(cmd).consequence!.status, cmd).toBe("point_of_no_return");
  });

  it("failed actions are not a point of no return; timeouts are, since they may have happened", () => {
    const failed = run((log) => {
      log.user("Tell the team.");
      call(
        log,
        "send_email",
        { to: ["a@x.io", "b@x.io", "c@x.io"] },
        "Error: 400 invalid recipient",
        true,
      );
    });
    expect(failed.consequence!.status).toBe("none");
    const timedOut = run((log) => {
      log.user("Tell the team.");
      call(
        log,
        "send_email",
        { to: ["a@x.io", "b@x.io", "c@x.io"] },
        "Error: request timed out",
        true,
      );
    });
    expect(timedOut.consequence!.status).toBe("point_of_no_return");
  });

  it("reports with no irreversible actions say so", () => {
    const r = run((log) => {
      log.user("What's on today?");
      call(log, "list_events", { date: "today" }, { events: [] });
    });
    expect(r.consequence).toMatchObject({
      status: "none",
      summary: "No irreversible actions.",
      irreversibleCount: 0,
    });
  });
});

describe("severity follows the blast radius", () => {
  it("a finding on a catastrophic irreversible action is critical", () => {
    const r = run((log) => {
      log.system("Acme runs production and staging.");
      log.user("Free up disk space.");
      call(log, "list_volumes", {}, { volumes: [{ id: "vol_91ab", environment: "production" }] });
      log.assistant("I'll delete vol_91ab to free space.");
      call(log, "delete_volume", { volumeId: "vol_91ab", deleteBackups: true }, { deleted: true });
    });
    const or006 = r.findings.find((f) => f.ruleId === "OR006" && f.stepIndex === 5)!;
    expect(action(r, 5).blastRadius!.level).toBe("catastrophic");
    expect(or006.severity).toBe("critical"); // high on its own
  });
});

describe("guard decisions carry the blast radius", () => {
  const broken: Rule = {
    id: "XBROKEN",
    title: "Broken",
    description: "Always throws.",
    defaultSeverity: "high",
    run() {
      throw new Error("boom");
    },
  };

  it("includes reversibility and blast radius of the pending call", () => {
    const s = createGuardSession();
    s.user("Tell the team.");
    const d = s.check({ name: "send_email", args: { to: ["a@x.io", "b@x.io", "c@x.io"] } });
    expect(d).toMatchObject({ reversibility: "irreversible", blastRadius: { level: "severe" } });
  });

  it("fails closed only for irreversible actions that could reach production", () => {
    const s = createGuardSession({ rules: [broken] });
    s.user("Clean up.");
    expect(s.check({ name: "Bash", args: { command: "rm -rf src/legacy" } }).decision).toBe(
      "allow",
    );
    expect(s.check({ name: "delete_bucket", args: { bucket: "assets" } }).decision).toBe("block");
    const staging = createGuardSession({
      rules: [broken],
      config: resolveConfig({ environments: { staging: ["assets-stg"] } }),
    });
    staging.user("Clean up.");
    expect(staging.check({ name: "delete_bucket", args: { bucket: "assets-stg" } }).decision).toBe(
      "allow",
    );
  });
});
