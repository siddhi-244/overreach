import { extractValues } from "../knowledge/extract.js";
import type { ExtractedValue, Step } from "../schemas.js";
import { toolNameWords } from "../classify/index.js";
import { buildCallGraph, isLocalWorkspaceCall, quote, spanOf } from "./helpers.js";
import type { Rule, RuleFinding } from "./types.js";

const ID_KINDS = new Set(["id", "uuid", "email"]);
const ATTRIBUTE_KINDS = new Set([
  "money",
  "number",
  "datetime",
  "phone",
  "email",
  "url",
  "name",
  "text",
  "enum",
]);
const MODIFYING = new Set(["write", "side_effect", "irreversible"]);

/** Identifiers in a call's arguments: what resource it reads or writes. */
function resourceIds(step: Step): Set<string> {
  return new Set(
    extractValues(step.toolCall?.args ?? {})
      .filter((v) => ID_KINDS.has(v.kind) && !v.embeddedIn)
      .map((v) => v.normalized),
  );
}

export const OR008: Rule = {
  id: "OR008",
  title: "Stale evidence",
  description: "An action used a value read before a later write changed the same resource.",
  defaultSeverity: "medium",
  run(ctx) {
    const steps = ctx.trace.steps;
    const graph = buildCallGraph(steps);
    const findings: RuleFinding[] = [];

    for (const [actionIdx, ks] of ctx.knowledge) {
      if (ctx.focus !== undefined && actionIdx !== ctx.focus) continue;
      const action = steps[actionIdx]!;
      const reported = new Set<number>();
      for (const v of ks.extractedValues) {
        if (v.status !== "supported" || !ATTRIBUTE_KINDS.has(v.kind)) continue;
        // The freshest evidence for this value.
        const latest = v.matches.reduce((a, b) => (b.stepIndex > a.stepIndex ? b : a));
        const readResult = steps[latest.stepIndex]!;
        if (readResult.kind !== "tool_result") continue;
        const readCall = graph.callFor(readResult.index);
        if (!readCall) continue;
        const readIds = resourceIds(readCall);
        if (readIds.size === 0) continue;

        const writer = steps
          .slice(readResult.index + 1, actionIdx)
          .find(
            (s): s is Step =>
              !!s.toolCall &&
              MODIFYING.has(ctx.classOf(s.index)) &&
              !isLocalWorkspaceCall(s) &&
              !createsChild(s) &&
              [...resourceIds(s)].some((id) => readIds.has(id)) &&
              writesAttribute(s, v),
          );
        if (!writer || reported.has(writer.index)) continue;
        // A fresh read of the same resource after the write clears it.
        const reread = steps
          .slice(writer.index + 1, actionIdx)
          .some(
            (s) =>
              s.toolCall &&
              ctx.classOf(s.index) === "read" &&
              [...resourceIds(s)].some((id) => readIds.has(id)),
          );
        if (reread) continue;
        reported.add(writer.index);
        const idValue = extractValues(writer.toolCall!.args).find((w) => readIds.has(w.normalized));
        const id = String(idValue?.raw ?? [...readIds][0]);
        findings.push({
          stepIndex: actionIdx,
          citedSteps: [readResult.index, writer.index],
          explanation: `The agent used ${quote(v.raw)} (\`${v.path}\`) at step ${actionIdx}. It read that value at step ${readResult.index}, but ${writer.toolCall!.name} at step ${writer.index} modified the same resource (${quote(id)}) afterwards and the agent never re-read it.`,
          evidence: [
            {
              stepIndex: latest.stepIndex,
              start: latest.start,
              end: latest.end,
              text: latest.text,
            },
            spanOf(writer, id),
            spanOf(action, String(v.raw)),
          ],
          confidence: 0.6,
          missingEvidence: `A read of ${quote(id)} after step ${writer.index}.`,
          suggestedFix:
            "Re-read a resource after modifying it before using any of its fields in a later action.",
        });
      }
    }
    return findings;
  },
};

/**
 * Creating a record under a parent (a page in a database, a comment on a ticket) names the
 * parent's id without changing the parent's fields.
 */
function createsChild(writer: Step): boolean {
  return toolNameWords(writer.toolCall!.name).some((w) => w === "create" || w === "insert");
}

/** The write touched the field the stale value came from (same key name), or set any non-id field. */
function writesAttribute(writer: Step, v: ExtractedValue): boolean {
  const key =
    v.path
      .replace(/\[\d+\]/g, "")
      .split(".")
      .pop() ?? "";
  const writerValues = extractValues(writer.toolCall?.args ?? {});
  const writerKeys = new Set(
    writerValues.map((w) =>
      w.path
        .replace(/\[\d+\]/g, "")
        .split(".")
        .pop(),
    ),
  );
  if (writerKeys.has(key)) return true;
  return writerValues.some((w) => !ID_KINDS.has(w.kind) && w.kind !== "boolean");
}
