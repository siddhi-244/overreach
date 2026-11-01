import type { KnowledgeState, Step } from "@overreach/core";
import { stepTitle } from "@/lib/report-utils";
import styles from "./report.module.css";

export function ProvenanceTable({
  knowledge,
  steps,
  onJump,
}: {
  knowledge: KnowledgeState;
  steps: Step[];
  onJump: (i: number) => void;
}) {
  if (knowledge.extractedValues.length === 0)
    return <p className={styles.muted}>This call has no argument values to trace.</p>;
  return (
    <table className={styles.provTable}>
      <caption className="visually-hidden">Argument provenance</caption>
      <thead>
        <tr>
          <th scope="col">Argument</th>
          <th scope="col">Kind</th>
          <th scope="col">Value</th>
          <th scope="col">Source</th>
        </tr>
      </thead>
      <tbody>
        {knowledge.extractedValues.map((v, i) => {
          const raw = typeof v.raw === "string" ? v.raw : JSON.stringify(v.raw);
          const m = v.matches[0];
          return (
            <tr
              key={i}
              className={
                v.status === "unsupported" && !["text", "name", "number"].includes(v.kind)
                  ? styles.provBad
                  : undefined
              }
            >
              <td className="mono">
                {v.path}
                {v.embeddedIn ? <span className={styles.muted}> (inside text)</span> : null}
              </td>
              <td>{v.kind}</td>
              <td className="mono">{raw.length > 60 ? `${raw.slice(0, 59)}…` : raw}</td>
              <td>
                {v.status === "skipped" && (
                  <span className={styles.muted}>Not checked: {v.skipReason}</span>
                )}
                {v.status === "unsupported" && (
                  <span className={styles.unsupportedLabel}>
                    {["text", "name", "number"].includes(v.kind)
                      ? "No source (composed or inferred)"
                      : "Unsupported: no source found before this step"}
                  </span>
                )}
                {v.status === "supported" && m && (
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => onJump(m.stepIndex)}
                  >
                    Step {m.stepIndex} · {stepTitle(steps[m.stepIndex]!)} · {m.method}
                    {m.jsonPath ? ` ${m.jsonPath}` : ""}
                    {v.matches.length > 1 ? ` (+${v.matches.length - 1})` : ""}
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
