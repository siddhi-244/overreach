"use client";

import { InterventionCard } from "./InterventionCard";
import { SEVERITIES, type Finding, type Severity, type Step } from "@overreach/core";
import { forwardRef } from "react";
import { SEVERITY_LABEL, stepTitle } from "@/lib/report-utils";
import styles from "./report.module.css";
import { SeverityBadge } from "./SeverityBadge";

export interface FindingFilters {
  rule: string;
  detector: "all" | "deterministic" | "judge";
  text: string;
}

export function filterFindings(findings: Finding[], f: FindingFilters): Finding[] {
  const q = f.text.trim().toLowerCase();
  return findings.filter(
    (x) =>
      (f.rule === "all" || x.ruleId === f.rule) &&
      (f.detector === "all" || x.detector === f.detector) &&
      (!q || `${x.id} ${x.ruleId} ${x.title} ${x.explanation}`.toLowerCase().includes(q)),
  );
}

export const FindingsPanel = forwardRef<
  HTMLInputElement,
  {
    findings: Finding[];
    visible: Finding[];
    steps: Step[];
    filters: FindingFilters;
    onFilters: (f: FindingFilters) => void;
    activeId?: string;
    onSelect: (id: string) => void;
    onJump: (i: number) => void;
  }
>(function FindingsPanel(
  { findings, visible, steps, filters, onFilters, activeId, onSelect, onJump },
  filterRef,
) {
  const rules = [...new Set(findings.map((f) => f.ruleId))].sort();
  const groups = SEVERITIES.map(
    (s) => [s, visible.filter((f) => f.severity === s)] as [Severity, Finding[]],
  ).filter(([, l]) => l.length > 0);

  return (
    <aside className={styles.findings} aria-label="Findings">
      <div className={styles.filterBar}>
        <label className="visually-hidden" htmlFor="finding-filter">
          Filter findings
        </label>
        <input
          id="finding-filter"
          ref={filterRef}
          className={styles.input}
          placeholder="Filter findings  ( / )"
          value={filters.text}
          onChange={(e) => onFilters({ ...filters, text: e.target.value })}
        />
        <div className={styles.filterSelects}>
          <label>
            <span className="visually-hidden">Rule</span>
            <select
              className={styles.select}
              value={filters.rule}
              onChange={(e) => onFilters({ ...filters, rule: e.target.value })}
            >
              <option value="all">All rules</option>
              {rules.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="visually-hidden">Detector</span>
            <select
              className={styles.select}
              value={filters.detector}
              onChange={(e) =>
                onFilters({ ...filters, detector: e.target.value as FindingFilters["detector"] })
              }
            >
              <option value="all">All detectors</option>
              <option value="deterministic">Deterministic</option>
              <option value="judge">Judge</option>
            </select>
          </label>
        </div>
      </div>

      {findings.length === 0 && (
        <div className={styles.empty}>
          <p>
            <strong>No findings.</strong>
          </p>
          <p className={styles.muted}>
            Every rule ran and none fired. Deterministic checks cannot see everything; the LLM judge
            adds semantic checks.
          </p>
        </div>
      )}
      {findings.length > 0 && visible.length === 0 && (
        <p className={styles.empty}>No findings match these filters.</p>
      )}

      {groups.map(([sev, list]) => (
        <section
          key={sev}
          className={styles.findingGroup}
          aria-label={`${SEVERITY_LABEL[sev]} findings`}
        >
          <h3 className={styles.groupTitle}>
            <SeverityBadge severity={sev} count={list.length} />
          </h3>
          <ol className={styles.findingList}>
            {list.map((f) => {
              const active = f.id === activeId;
              return (
                <li key={f.id}>
                  <article
                    className={`${styles.card} ${active ? styles.cardActive : ""} ${styles[`cardSev_${f.severity}`]}`}
                  >
                    <button
                      type="button"
                      className={styles.cardHead}
                      onClick={() => onSelect(f.id)}
                      aria-expanded={active}
                    >
                      <span className={styles.incidentTag}>{f.id}</span>
                      <span className={styles.cardTitle}>
                        {f.ruleId} · {f.title}
                      </span>
                      <span className={styles.cardStep}>step {f.stepIndex}</span>
                    </button>
                    <p className={styles.cardText}>{f.explanation}</p>
                    {active && (
                      <div className={styles.cardMore}>
                        {f.evidence.length > 0 && (
                          <div>
                            <h4 className={styles.cardLabel}>Evidence</h4>
                            <ul className={styles.quoteList}>
                              {f.evidence.map((e, i) => (
                                <li key={i}>
                                  <button
                                    type="button"
                                    className={styles.linkBtn}
                                    onClick={() => onJump(e.stepIndex)}
                                  >
                                    Step {e.stepIndex} ·{" "}
                                    {stepTitle(steps[e.stepIndex] ?? ({ kind: "user" } as Step))}
                                  </button>
                                  <q className={styles.quote}>
                                    {e.text.length > 220 ? `${e.text.slice(0, 219)}…` : e.text}
                                  </q>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {f.missingEvidence && (
                          <div>
                            <h4 className={styles.cardLabel}>Missing evidence</h4>
                            <p className={styles.cardText}>{f.missingEvidence}</p>
                          </div>
                        )}
                        {f.citedSteps.length > 0 && (
                          <div>
                            <h4 className={styles.cardLabel}>See steps</h4>
                            <p className={styles.citedList}>
                              {f.citedSteps.map((i) => (
                                <button
                                  key={i}
                                  type="button"
                                  className={styles.stepChip}
                                  onClick={() => onJump(i)}
                                >
                                  {i}
                                </button>
                              ))}
                            </p>
                          </div>
                        )}
                        {f.suggestedFix && (
                          <div>
                            <h4 className={styles.cardLabel}>Suggested fix</h4>
                            <p className={styles.cardText}>{f.suggestedFix}</p>
                          </div>
                        )}
                        {f.intervention && (
                          <InterventionCard intervention={f.intervention} onJump={onJump} />
                        )}
                        <p className={styles.cardFoot}>
                          {f.detector === "judge" ? "LLM judge" : "Deterministic"}
                          {f.confirmedByJudge ? " · confirmed by judge" : ""} · confidence{" "}
                          {f.confidence.toFixed(2)}
                        </p>
                      </div>
                    )}
                  </article>
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </aside>
  );
});
