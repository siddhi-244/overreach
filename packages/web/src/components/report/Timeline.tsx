"use client";

import type { ActionRecord, Finding, Step } from "@overreach/core";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef } from "react";
import { CLASS_LABEL, stepPreview, stepTitle, worstSeverity } from "@/lib/report-utils";
import { KindIcon, SeverityIcon } from "./icons";
import styles from "./report.module.css";

const ROW = 52;

export function Timeline({
  steps,
  actions,
  byStep,
  selected,
  onSelect,
  trail,
  knewMode,
  pointOfNoReturn,
}: {
  steps: Step[];
  actions: Map<number, ActionRecord>;
  byStep: Map<number, Finding[]>;
  selected: number;
  onSelect: (i: number) => void;
  /** Steps cited by the selected finding (the evidence trail). */
  trail: number[];
  knewMode: boolean;
  /** Step after which the outcome could no longer be undone. */
  pointOfNoReturn?: number;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: steps.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW,
    overscan: 12,
  });

  useEffect(() => {
    virtualizer.scrollToIndex(selected, { align: "auto" });
  }, [selected, virtualizer]);

  const trailSet = new Set(trail);
  const lo = trail.length > 1 ? Math.min(...trail) : -1;
  const hi = trail.length > 1 ? Math.max(...trail) : -1;

  return (
    <div
      className={styles.tapeScroll}
      ref={scrollRef}
      role="listbox"
      aria-label="Trace timeline"
      aria-activedescendant={`step-${selected}`}
      tabIndex={0}
    >
      <div className={styles.tapeInner} style={{ height: virtualizer.getTotalSize() }}>
        <div className={styles.tapeLine} aria-hidden="true" />
        {lo >= 0 && (
          <div
            className={styles.trailLine}
            style={{ top: lo * ROW + ROW / 2, height: (hi - lo) * ROW }}
            aria-hidden="true"
          />
        )}
        {pointOfNoReturn !== undefined && (
          <div
            className={styles.ponrLine}
            style={{ top: (pointOfNoReturn + 1) * ROW - 1 }}
            role="separator"
            aria-label={`Point of no return after step ${pointOfNoReturn}`}
          >
            <span>Point of no return</span>
          </div>
        )}
        {virtualizer.getVirtualItems().map((v) => {
          const step = steps[v.index]!;
          const findings = byStep.get(step.index);
          const worst = worstSeverity(findings);
          const action = actions.get(step.index);
          const isSel = step.index === selected;
          const dim = knewMode && step.index > selected;
          return (
            <div
              key={v.key}
              id={`step-${step.index}`}
              role="option"
              aria-selected={isSel}
              className={[
                styles.row,
                isSel && styles.rowSelected,
                trailSet.has(step.index) && styles.rowTrail,
                dim && styles.rowDim,
                step.meta?.inferred && styles.rowInferred,
              ]
                .filter(Boolean)
                .join(" ")}
              style={{ transform: `translateY(${v.start}px)`, height: ROW }}
              onClick={() => onSelect(step.index)}
              aria-label={`Step ${step.index}, ${stepTitle(step)}${step.meta?.inferred ? " (inferred)" : ""}${findings ? `, ${findings.length} finding${findings.length > 1 ? "s" : ""}` : ""}`}
            >
              <span className={styles.rowIndex}>{step.index}</span>
              <span
                className={`${styles.marker} ${worst ? styles[`marker_${worst}`] : ""}`}
                aria-hidden="true"
              >
                {trailSet.has(step.index) ? <span className={styles.trailDot} /> : null}
              </span>
              <span className={styles.rowKind} data-kind={step.kind}>
                <KindIcon kind={step.kind} />
              </span>
              <span className={styles.rowBody}>
                <span className={styles.rowTitle}>
                  {stepTitle(step)}
                  {action && (
                    <span
                      className={`${styles.classBadge} ${styles[`class_${action.actionClass}`]}`}
                    >
                      {CLASS_LABEL[action.actionClass]}
                    </span>
                  )}
                  {step.toolResult?.isError && <span className={styles.errorTag}>error</span>}
                  {step.meta?.inferred && <span className={styles.inferredTag}>inferred</span>}
                </span>
                <span className={styles.rowPreview}>{stepPreview(step, 70)}</span>
              </span>
              {findings && (
                <span className={styles.rowTags}>
                  {findings.slice(0, 2).map((f) => (
                    <span key={f.id} className={`${styles.tag} ${styles[`sev_${f.severity}`]}`}>
                      <SeverityIcon severity={f.severity} size={9} />
                      {f.id.replace("F-0", "")}
                    </span>
                  ))}
                  {findings.length > 2 && (
                    <span className={styles.tagMore}>+{findings.length - 2}</span>
                  )}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
