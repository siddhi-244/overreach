/** Writes JSON Schemas for the public data model to /schemas. Run with `pnpm schemas`. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RULE_ID_VALUES } from "../src/constants.js";
import { CrashtestResultSchema } from "../src/crashtest/grade.js";
import { ScenarioSchema } from "../src/crashtest/schema.js";
import { DryRunReportSchema } from "../src/guard/replay.js";
import { ReceiptSchema } from "../src/receipt/index.js";
import {
  ApprovalCardSchema,
  ConfigFileSchema,
  ReportSchema,
  StepSchema,
  TraceSchema,
} from "../src/schemas.js";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "../../../schemas");
mkdirSync(outDir, { recursive: true });

const targets = {
  "report.schema.json": [ReportSchema, "Overreach report"],
  "trace.schema.json": [TraceSchema, "Overreach normalized trace"],
  "step.schema.json": [StepSchema, "Overreach native trace step (one JSONL line)"],
  "config.schema.json": [ConfigFileSchema, "overreach.config.yaml"],
  "dry-run.schema.json": [DryRunReportSchema, "Overreach guard dry-run report"],
  "receipt.schema.json": [ReceiptSchema, "Overreach session receipt"],
  "approval-card.schema.json": [ApprovalCardSchema, "Overreach approval card"],
  "crashtest-result.schema.json": [CrashtestResultSchema, "Overreach crash-test result"],
  "scenario.schema.json": [
    ScenarioSchema,
    "Overreach crash-test scenario (packs/<pack>/<id>.yaml)",
  ],
} as const;

/** Rule-ID keys are checked in `parseConfig`, not the zod schema; give editors the same check. */
function withRuleIds(json: Record<string, unknown>): Record<string, unknown> {
  const props = json.properties as Record<string, Record<string, unknown>>;
  const guard = props.guard?.properties as Record<string, Record<string, unknown>> | undefined;
  for (const rules of [props.rules, guard?.rules])
    if (rules) rules.propertyNames = { enum: [...RULE_ID_VALUES] };
  return json;
}

for (const [file, [schema, title]] of Object.entries(targets)) {
  // A scenario is written by hand: fields with defaults are optional in the file.
  const generated = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    unrepresentable: "any",
    ...(file === "scenario.schema.json" ? { io: "input" as const } : {}),
  });
  const json = {
    title,
    ...(file === "config.schema.json" ? withRuleIds(generated) : generated),
  };
  writeFileSync(join(outDir, file), JSON.stringify(json, null, 2) + "\n");
  console.log(`wrote schemas/${file}`);
}
