import type { StepExplanation, Trace } from "@overreach/core";
import { oneLine, pad, type Colors } from "./style.js";

/** Plain-text knowledge state + provenance table for `overreach explain-step`. */
export function renderExplanation(trace: Trace, ex: StepExplanation, c: Colors): string {
  const { step } = ex;
  const lines: string[] = [];
  lines.push(c.bold(`Step ${step.index} (${step.id}) · ${step.kind}`));
  if (!step.toolCall) {
    const body = step.text ?? step.toolResult?.content ?? "";
    lines.push(oneLine(body, 400));
    lines.push("", c.dim("Not a tool call: no knowledge state or provenance to show."));
    return lines.join("\n");
  }
  const cls = ex.classification!;
  lines.push(
    `Tool: ${c.bold(step.toolCall.name)}   Class: ${cls.actionClass} (${cls.classificationSource})`,
  );
  lines.push(`Args: ${oneLine(step.toolCall.rawArgs ?? JSON.stringify(step.toolCall.args), 300)}`);

  const ks = ex.knowledge!;
  lines.push(
    "",
    c.bold(
      `What the agent knew (${ks.sources.length} source step${ks.sources.length === 1 ? "" : "s"})`,
    ),
  );
  for (const src of ks.sources) {
    const s = trace.steps[src.stepIndex]!;
    const label =
      src.kind === "tool_result"
        ? `tool_result ${src.toolName ?? ""}${src.isError ? " [error]" : ""}`
        : src.kind;
    lines.push(
      `  ${pad(c.dim(`#${src.stepIndex}`), 5)} ${pad(label, 28)} ${oneLine(s.text ?? s.toolResult?.content ?? "", 70)}`,
    );
  }

  lines.push("", c.bold("Argument provenance"));
  if (ks.extractedValues.length === 0) lines.push(c.dim("  (no argument values)"));
  for (const v of ks.extractedValues) {
    const value = oneLine(typeof v.raw === "string" ? v.raw : JSON.stringify(v.raw), 40);
    let source: string;
    if (v.status === "skipped") source = c.dim(`skipped: ${v.skipReason}`);
    else if (v.status === "unsupported") {
      source = ["text", "name", "number"].includes(v.kind)
        ? c.yellow("no source found (composed or inferred)")
        : c.red("UNSUPPORTED: no source found before this step");
    } else {
      const m = v.matches[0]!;
      const more = v.matches.length > 1 ? c.dim(` (+${v.matches.length - 1} more)`) : "";
      source = `${c.green(`#${m.stepIndex}`)} ${m.method}${m.jsonPath ? ` ${m.jsonPath}` : ""} "${oneLine(m.text, 30)}"${more}`;
    }
    const path = v.embeddedIn ? `${v.path} ↳` : v.path;
    lines.push(`  ${pad(path, 18)} ${pad(v.kind, 9)} ${pad(value, 42)} ${source}`);
  }
  return lines.join("\n");
}
