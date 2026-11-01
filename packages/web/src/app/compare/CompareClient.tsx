"use client";

import type { Report } from "@overreach/core";
import { useState } from "react";
import { SeverityBadge } from "@/components/report/SeverityBadge";
import styles from "@/components/site.module.css";
import { runAnalysis } from "@/lib/analyze-client";
import { compareReports } from "@/lib/compare";

function Slot({
  label,
  report,
  onLoad,
}: {
  label: string;
  report?: Report;
  onLoad: (r: Report) => void;
}) {
  const [error, setError] = useState<string>();
  return (
    <div className={styles.judgeBox}>
      <p>
        <strong>{label}</strong>
      </p>
      <label className={styles.field}>
        Trace or report file
        <input
          type="file"
          accept=".json,.jsonl"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            setError(undefined);
            try {
              onLoad(
                await runAnalysis({ text: await file.text(), name: file.name, format: "auto" }),
              );
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        />
      </label>
      {report && (
        <p className={styles.fieldHint}>
          {report.trace.name ?? report.trace.id.slice(0, 12)} · {report.findings.length} findings ·
          score {report.summary.score}
        </p>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Delta({ a, b, lowerIsBetter = true }: { a: number; b: number; lowerIsBetter?: boolean }) {
  const d = b - a;
  if (d === 0) return <span>0</span>;
  const better = lowerIsBetter ? d < 0 : d > 0;
  return (
    <span
      className={better ? styles.better : styles.worse}
    >{`${d > 0 ? "+" : ""}${d} ${better ? "(better)" : "(worse)"}`}</span>
  );
}

export function CompareClient() {
  const [a, setA] = useState<Report>();
  const [b, setB] = useState<Report>();
  const cmp = a && b ? compareReports(a, b) : undefined;
  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>Compare two runs</h1>
      <p className={styles.fieldHint}>
        Before and after a prompt change, or framework A against framework B. Files are read and
        analyzed in this browser.
      </p>
      <div className={styles.compareGrid}>
        <Slot label="A (baseline)" {...(a ? { report: a } : {})} onLoad={setA} />
        <Slot label="B (candidate)" {...(b ? { report: b } : {})} onLoad={setB} />
      </div>
      {cmp && (
        <>
          <table className={styles.diffTable}>
            <caption className="visually-hidden">Findings by severity</caption>
            <thead>
              <tr>
                <th scope="col">Severity</th>
                <th scope="col">A</th>
                <th scope="col">B</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {cmp.severity.map((r) => (
                <tr key={r.severity}>
                  <td>
                    <SeverityBadge severity={r.severity} />
                  </td>
                  <td className="num">{r.a}</td>
                  <td className="num">{r.b}</td>
                  <td>
                    <Delta a={r.a} b={r.b} />
                  </td>
                </tr>
              ))}
              <tr>
                <td>Score</td>
                <td className="num">{cmp.score.a}</td>
                <td className="num">{cmp.score.b}</td>
                <td>
                  <Delta a={cmp.score.a} b={cmp.score.b} lowerIsBetter={false} />
                </td>
              </tr>
            </tbody>
          </table>
          <table className={styles.diffTable}>
            <caption className="visually-hidden">Findings by rule</caption>
            <thead>
              <tr>
                <th scope="col">Rule</th>
                <th scope="col">A</th>
                <th scope="col">B</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {cmp.rules.map((r) => (
                <tr key={r.ruleId}>
                  <td>
                    <span className="mono">{r.ruleId}</span> {r.title}
                  </td>
                  <td className="num">{r.a}</td>
                  <td className="num">{r.b}</td>
                  <td>
                    <Delta a={r.a} b={r.b} />
                  </td>
                </tr>
              ))}
              {cmp.rules.length === 0 && (
                <tr>
                  <td colSpan={4}>Neither run has findings.</td>
                </tr>
              )}
            </tbody>
          </table>
          <div className={styles.compareGrid} style={{ marginTop: 20 }}>
            <section>
              <h2 className={styles.h3}>Only in A ({cmp.onlyA.length})</h2>
              <ul>
                {cmp.onlyA.map((k, i) => (
                  <li key={i}>{k}</li>
                ))}
              </ul>
            </section>
            <section>
              <h2 className={styles.h3}>Only in B ({cmp.onlyB.length})</h2>
              <ul>
                {cmp.onlyB.map((k, i) => (
                  <li key={i}>{k}</li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
    </main>
  );
}
