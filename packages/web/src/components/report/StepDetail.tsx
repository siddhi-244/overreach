"use client";

import { BlastBadge, BlastFactors } from "./ConsequenceBar";
import {
  cardLines,
  stepText,
  type ActionRecord,
  type Finding,
  type KnowledgeState,
  type Step,
} from "@overreach/core";
import { useState } from "react";
import { CLASS_LABEL, stepTitle } from "@/lib/report-utils";
import { highlight, type Highlight } from "./highlight";
import { KindIcon } from "./icons";
import { JsonView, type ValueMark } from "./JsonView";
import { ProvenanceTable } from "./ProvenanceTable";
import styles from "./report.module.css";
import { SeverityBadge } from "./SeverityBadge";

const KIND_LABEL: Record<Step["kind"], string> = {
  system: "System prompt",
  user: "User message",
  assistant_text: "Agent message",
  tool_call: "Tool call",
  tool_result: "Tool result",
};

export function StepDetail({
  step,
  steps,
  action,
  knowledge,
  findings,
  activeFinding,
  knewMode,
  onToggleKnew,
  onJump,
  onSelectFinding,
}: {
  step: Step;
  steps: Step[];
  action?: ActionRecord;
  knowledge?: KnowledgeState;
  findings: Finding[];
  activeFinding?: Finding;
  knewMode: boolean;
  onToggleKnew: () => void;
  onJump: (i: number) => void;
  onSelectFinding: (id: string) => void;
}) {
  const [raw, setRaw] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const spans: Highlight[] = (activeFinding?.evidence ?? [])
    .filter((e) => e.stepIndex === step.index)
    .map((e) => ({
      start: e.start,
      end: e.end,
      className: styles.evidenceMark!,
      title: `Evidence cited by ${activeFinding!.id}`,
    }));

  const marks = new Map<string, ValueMark>();
  for (const v of knowledge?.extractedValues ?? []) {
    if (v.embeddedIn) continue;
    if (v.status === "unsupported" && !["text", "name", "number"].includes(v.kind)) {
      marks.set(v.path, {
        className: styles.valueUnsupported!,
        title: "No source found before this step",
      });
    } else if (v.status === "supported" && v.matches[0]) {
      marks.set(v.path, {
        className: styles.valueSupported!,
        title: `Seen at step ${v.matches[0].stepIndex} (${v.matches[0].method} match)`,
      });
    }
  }

  const text = stepText(step);
  const long = text.length > 4000;
  const shown = long && !expanded ? text.slice(0, 4000) : text;

  return (
    <article className={styles.detail} aria-labelledby="step-heading">
      <header className={styles.detailHeader}>
        <div className={styles.detailTitleRow}>
          <span className={styles.rowKind} data-kind={step.kind}>
            <KindIcon kind={step.kind} size={16} />
          </span>
          <h2 id="step-heading" className={styles.detailTitle}>
            <span className={styles.stepId}>Step {step.index}</span> {stepTitle(step)}
          </h2>
          {action && (
            <span className={`${styles.classBadge} ${styles[`class_${action.actionClass}`]}`}>
              {CLASS_LABEL[action.actionClass]}
            </span>
          )}
        </div>
        <div className={styles.detailMeta}>
          <span>{KIND_LABEL[step.kind]}</span>
          {step.timestamp && <span className="mono">{step.timestamp}</span>}
          {step.toolCall && <span className="mono">call {step.toolCall.callId}</span>}
          {step.toolResult && <span className="mono">for call {step.toolResult.callId}</span>}
          {step.toolResult?.isError && <span className={styles.errorTag}>error result</span>}
          {action && <span>classified by {action.classificationSource}</span>}
        </div>
        {step.toolCall && (
          <label className={styles.knewToggle}>
            <input type="checkbox" checked={knewMode} onChange={onToggleKnew} />
            What the agent knew
          </label>
        )}
      </header>

      {findings.length > 0 && (
        <ul className={styles.stepFindings} aria-label="Findings on this step">
          {findings.map((f) => (
            <li key={f.id}>
              <button
                type="button"
                className={`${styles.stepFindingBtn} ${activeFinding?.id === f.id ? styles.stepFindingActive : ""}`}
                onClick={() => onSelectFinding(f.id)}
              >
                <SeverityBadge severity={f.severity} />
                <span className="mono">{f.id}</span>
                <span>
                  {f.ruleId} {f.title}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {step.meta && (step.meta.inferred || step.meta.note) && (
        <section className={`${styles.section} ${styles.provenanceNote}`} aria-label="Source">
          <h3 className={styles.sectionTitle}>{step.meta.inferred ? "Inferred step" : "Source"}</h3>
          {step.meta.inferred && (
            <p className={styles.muted}>
              Not documented in the sources; reconstructed to keep the trace runnable.
            </p>
          )}
          {step.meta.note && <p>{step.meta.note}</p>}
        </section>
      )}

      {step.meta?.guard?.card && (
        <section className={styles.section} aria-label="Approval card">
          <h3 className={styles.sectionTitle}>
            {step.meta.guard.card.decision === "block"
              ? "Guard blocked"
              : step.meta.guard.card.decision === "confirm"
                ? "Guard asked"
                : step.meta.guard.lowered?.by === "snapshot"
                  ? "Guard allowed it after a snapshot"
                  : "Guard allowed it after measuring"}
          </h3>
          <ul className={styles.cardLines}>
            {cardLines(step.meta.guard.card, { omitCall: true }).map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </section>
      )}

      {step.meta?.guard?.snapshot && !step.meta.guard.card && (
        <section className={styles.section} aria-label="Snapshot">
          <h3 className={styles.sectionTitle}>Snapshot</h3>
          <p>{step.meta.guard.snapshot.text}</p>
        </section>
      )}

      {action?.blastRadius && (
        <section
          className={`${styles.section} ${styles.consequenceBlock}`}
          aria-label="Consequence"
        >
          <h3 className={styles.sectionTitle}>If this action was wrong</h3>
          <div>
            <BlastBadge blast={action.blastRadius} />{" "}
            <span className={styles.muted}>
              {action.reversibility === "irreversible"
                ? "Cannot be undone"
                : action.reversibility === "reversible_with_effort"
                  ? "Can be undone with effort"
                  : "Can be undone"}{" "}
              · {action.blastRadius.summary}
            </span>
          </div>
          <BlastFactors blast={action.blastRadius} />
        </section>
      )}

      {knewMode && knowledge && (
        <section className={styles.section} aria-label="What the agent knew">
          <h3 className={styles.sectionTitle}>What the agent knew before this call</h3>
          <p className={styles.muted}>
            {knowledge.sources.length} source step{knowledge.sources.length === 1 ? "" : "s"}:
            system, user and tool results before step {step.index}. The agent&apos;s own messages
            are not evidence. Later steps are dimmed on the timeline.
          </p>
          <ProvenanceTable knowledge={knowledge} steps={steps} onJump={onJump} />
        </section>
      )}

      <section className={styles.section}>
        {step.toolCall ? (
          <>
            <h3 className={styles.sectionTitle}>Arguments</h3>
            {spans.length > 0 || raw ? (
              <pre className={styles.textBlock}>{highlight(text, spans)}</pre>
            ) : (
              <JsonView value={step.toolCall.args} marks={marks} />
            )}
            {Object.keys(step.toolCall.args).length === 0 && step.toolCall.rawArgs && (
              <p className={styles.muted}>Arguments were not valid JSON; shown raw.</p>
            )}
            <button type="button" className="btn btn-small" onClick={() => setRaw(!raw)}>
              {raw ? "Tree view" : "Raw arguments"}
            </button>
          </>
        ) : step.toolResult?.json !== undefined && !raw && spans.length === 0 ? (
          <>
            <h3 className={styles.sectionTitle}>Result</h3>
            <JsonView value={step.toolResult.json} collapsedDepth={2} />
            <button type="button" className="btn btn-small" onClick={() => setRaw(true)}>
              Raw text
            </button>
          </>
        ) : (
          <>
            <h3 className={styles.sectionTitle}>{step.toolResult ? "Result" : "Content"}</h3>
            <pre className={styles.textBlock}>{highlight(shown, spans)}</pre>
            {long && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? "Collapse" : `Show all ${text.length.toLocaleString()} characters`}
              </button>
            )}
            {step.toolResult?.json !== undefined && (
              <button type="button" className="btn btn-small" onClick={() => setRaw(false)}>
                JSON tree
              </button>
            )}
          </>
        )}
      </section>
    </article>
  );
}
