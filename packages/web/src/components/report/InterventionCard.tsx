"use client";

import type { Intervention } from "@overreach/core";
import { useState } from "react";
import styles from "./report.module.css";

/** What a guard could have done, and what the agent should have asked, for one finding. */
export function InterventionCard({
  intervention: iv,
  onJump,
}: {
  intervention: Intervention;
  onJump: (stepIndex: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(iv.policy);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context, file://): the policy is still selectable.
    }
  };
  return (
    <div className={styles.intervention}>
      <h4 className={styles.cardLabel}>Intervention</h4>
      <p className={styles.cardText}>
        Earliest:{" "}
        <button type="button" className={styles.stepChip} onClick={() => onJump(iv.earliestStep)}>
          step {iv.earliestStep}
        </button>{" "}
        <span className={styles.muted}>{iv.earliestReason}</span>
      </p>
      <p className={styles.interventionQuestion}>
        <span className={styles.muted}>
          {iv.questionSource === "judge"
            ? "Should have asked (tailored by the judge)"
            : "Should have asked"}
        </span>
        <q>{iv.question}</q>
      </p>
      {iv.check && (
        <p className={styles.cardText}>
          <span className={styles.muted}>Check first: </span>
          {iv.check}
        </p>
      )}
      <div>
        <div className={styles.policyHead}>
          <span className={styles.muted}>Guard policy</span>
          <button type="button" className="btn btn-small" onClick={copy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <pre className={styles.policyBlock}>{iv.policy}</pre>
      </div>
      <div>
        <span className={styles.muted}>Safe path</span>
        <ol className={styles.safePath}>
          {iv.safePath.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      </div>
    </div>
  );
}
