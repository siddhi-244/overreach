"use client";

import { useEffect, useRef } from "react";
import styles from "./report.module.css";

const SHORTCUTS: [string, string][] = [
  ["j / k", "Next / previous step"],
  ["n / p", "Next / previous finding"],
  ["w", "Toggle “What the agent knew”"],
  ["/", "Filter findings"],
  ["?", "Show or hide this sheet"],
  ["Esc", "Close"],
];

export function ShortcutSheet({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className={styles.modalBackdrop} onClick={onClose}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-title"
        tabIndex={-1}
        ref={ref}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="shortcut-title" className={styles.sectionTitle}>
          Keyboard shortcuts
        </h2>
        <dl className={styles.shortcuts}>
          {SHORTCUTS.map(([k, d]) => (
            <div key={k}>
              <dt>
                {k.split(" / ").map((x, i) => (
                  <span key={x}>
                    {i > 0 && " / "}
                    <kbd>{x}</kbd>
                  </span>
                ))}
              </dt>
              <dd>{d}</dd>
            </div>
          ))}
        </dl>
        <button type="button" className="btn btn-small" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
