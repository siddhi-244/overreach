"use client";

import type { BlastRadius, Consequence } from "@overreach/core";
import styles from "./report.module.css";

const FACTORS: Array<[keyof BlastRadius["reasons"], string]> = [
  ["environment", "Environment"],
  ["scope", "Scope"],
  ["recoverability", "Recoverability"],
  ["externality", "Reach"],
];

export function BlastBadge({ blast }: { blast: BlastRadius }) {
  return (
    <span className={`${styles.blastBadge} ${styles[`blast_${blast.level}`]}`}>
      Blast radius: {blast.level}
    </span>
  );
}

/** Each blast-radius factor with the evidence behind it. */
export function BlastFactors({ blast }: { blast: BlastRadius }) {
  return (
    <dl className={styles.blastFactors}>
      {FACTORS.map(([key, label]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd>{blast.reasons[key]}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The report headline: the point of no return and how bad it was, or that there was none. */
export function ConsequenceBar({
  consequence,
  onJump,
}: {
  consequence: Consequence;
  onJump: (stepIndex: number) => void;
}) {
  const p = consequence.pointOfNoReturn;
  if (!p) {
    return (
      <div
        className={`${styles.consequence} ${consequence.status === "none" ? styles.consequenceOk : styles.consequenceQuiet}`}
      >
        {consequence.summary}
        {consequence.firstIrreversible && (
          <button
            type="button"
            className={styles.linkBtn}
            onClick={() => onJump(consequence.firstIrreversible!.stepIndex)}
          >
            first at step {consequence.firstIrreversible.stepIndex}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className={styles.consequence} role="status">
      <button type="button" className={styles.ponrLink} onClick={() => onJump(p.stepIndex)}>
        Point of no return: step {p.stepIndex}
      </button>
      <code className={styles.ponrLabel}>{p.label}</code>
      <BlastBadge blast={p.blastRadius} />
      <span className={styles.ponrSummary}>{p.blastRadius.summary}</span>
    </div>
  );
}
