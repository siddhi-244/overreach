/** Writes JSON Schemas for the public data model to /schemas. Run with `pnpm schemas`. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ConfigFileSchema, ReportSchema, StepSchema, TraceSchema } from "../src/schemas.js";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "../../../schemas");
mkdirSync(outDir, { recursive: true });

const targets = {
  "report.schema.json": [ReportSchema, "Overreach report"],
  "trace.schema.json": [TraceSchema, "Overreach normalized trace"],
  "step.schema.json": [StepSchema, "Overreach native trace step (one JSONL line)"],
  "config.schema.json": [ConfigFileSchema, "overreach.config.yaml"],
} as const;

for (const [file, [schema, title]] of Object.entries(targets)) {
  const json = {
    title,
    ...z.toJSONSchema(schema, { target: "draft-2020-12", unrepresentable: "any" }),
  };
  writeFileSync(join(outDir, file), JSON.stringify(json, null, 2) + "\n");
  console.log(`wrote schemas/${file}`);
}
