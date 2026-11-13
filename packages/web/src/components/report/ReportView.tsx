"use client";

import { explainStep, SEVERITIES, type Report } from "@overreach/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { downloadText, findingsByStep, reportFileStem, traceFromReport } from "@/lib/report-utils";
import { filterFindings, FindingsPanel, type FindingFilters } from "./FindingsPanel";
import { ConsequenceBar } from "./ConsequenceBar";
import { Logo } from "./icons";
import styles from "./report.module.css";
import { SeverityBadge } from "./SeverityBadge";
import { ShortcutSheet } from "./ShortcutSheet";
import { StepDetail } from "./StepDetail";
import { ThemeToggle } from "./ThemeToggle";
import { Timeline } from "./Timeline";

export interface ReportViewProps {
  report: Report;
  /** Builds a self-contained HTML file for this report. Omitted when unavailable. */
  exportHtml?: () => Promise<string>;
  /** Extra controls for the top bar (e.g. "New trace" in the web app). */
  actions?: ReactNode;
  homeHref?: string;
}

function isTyping(el: EventTarget | null): boolean {
  return (
    el instanceof HTMLElement &&
    (el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT" ||
      el.isContentEditable)
  );
}

export function ReportView({ report, exportHtml, actions, homeHref }: ReportViewProps) {
  const steps = useMemo(() => report.steps ?? [], [report]);
  const trace = useMemo(() => traceFromReport(report), [report]);
  const actionMap = useMemo(() => new Map(report.actions.map((a) => [a.stepIndex, a])), [report]);
  const byStep = useMemo(() => findingsByStep(report.findings), [report]);

  const [selected, setSelected] = useState(() => report.findings[0]?.stepIndex ?? 0);
  const [activeId, setActiveId] = useState<string | undefined>(report.findings[0]?.id);
  const [knewMode, setKnewMode] = useState(false);
  const [filters, setFilters] = useState<FindingFilters>({
    rule: "all",
    detector: "all",
    text: "",
  });
  const [showKeys, setShowKeys] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [busy, setBusy] = useState(false);
  const filterRef = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => filterFindings(report.findings, filters), [report, filters]);
  const active = report.findings.find((f) => f.id === activeId);
  const step = steps[selected];
  const knowledge = useMemo(() => {
    if (!step?.toolCall) return undefined;
    try {
      return explainStep(trace, selected, report.config).knowledge;
    } catch {
      return undefined;
    }
  }, [trace, selected, step, report.config]);

  const trail = useMemo(() => {
    if (!active) return [];
    return [
      ...new Set([
        active.stepIndex,
        ...active.citedSteps,
        ...active.evidence.map((e) => e.stepIndex),
      ]),
    ].sort((a, b) => a - b);
  }, [active]);

  const selectStep = useCallback(
    (i: number) => {
      if (i < 0 || i >= steps.length) return;
      setSelected(i);
      setDrawer(false);
      // Stepping onto a step with findings makes its most severe finding active; otherwise the
      // current finding's evidence trail stays visible while you walk through it.
      const here = byStep.get(i);
      if (here?.length && !here.some((f) => f.id === activeId)) setActiveId(here[0]!.id);
    },
    [steps.length, byStep, activeId],
  );

  const selectFinding = useCallback(
    (id: string) => {
      const f = report.findings.find((x) => x.id === id);
      if (!f) return;
      setActiveId(id);
      setSelected(f.stepIndex);
    },
    [report.findings],
  );

  const moveFinding = useCallback(
    (delta: number) => {
      if (visible.length === 0) return;
      const ordered = SEVERITIES.flatMap((s) => visible.filter((f) => f.severity === s));
      const i = ordered.findIndex((f) => f.id === activeId);
      const next = ordered[(i + delta + ordered.length) % ordered.length]!;
      selectFinding(next.id);
    },
    [visible, activeId, selectFinding],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        setShowKeys(false);
        setDrawer(false);
        if (isTyping(e.target)) (e.target as HTMLElement).blur();
        return;
      }
      if (isTyping(e.target)) return;
      switch (e.key) {
        case "j":
          selectStep(selected + 1);
          break;
        case "k":
          selectStep(selected - 1);
          break;
        case "n":
          moveFinding(1);
          break;
        case "p":
          moveFinding(-1);
          break;
        case "w":
          if (step?.toolCall) setKnewMode((v) => !v);
          break;
        case "/":
          e.preventDefault();
          filterRef.current?.focus();
          break;
        case "?":
          setShowKeys((v) => !v);
          break;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, selectStep, moveFinding, step]);

  const counts = report.summary.findingsBySeverity;
  const name =
    report.trace.name ?? report.trace.metadata.taskLabel ?? `trace ${report.trace.id.slice(0, 10)}`;

  const onExportHtml = async () => {
    if (!exportHtml) return;
    setBusy(true);
    try {
      downloadText(`${reportFileStem(report)}.html`, await exportHtml(), "text/html");
    } finally {
      setBusy(false);
    }
  };

  if (steps.length === 0) {
    return (
      <div className={styles.empty}>
        <p>This report does not include the trace steps, so there is no timeline to show.</p>
      </div>
    );
  }

  return (
    <div className={styles.app}>
      <header className={styles.topbar}>
        <a className={styles.brand} href={homeHref ?? "#"} aria-label="Overreach home">
          <Logo />
          <span className={styles.brandName}>Overreach</span>
        </a>
        <div className={styles.traceInfo}>
          <h1 className={styles.traceName} title={name}>
            {name}
          </h1>
          <p className={styles.traceMeta}>
            {report.trace.source} · {report.trace.stepCount} steps ·{" "}
            {report.summary.actionsAnalyzed} actions
            {report.trace.metadata.model ? ` · ${report.trace.metadata.model}` : ""}
            {report.judge ? ` · judge ${report.judge.model}` : " · deterministic only"}
          </p>
        </div>
        <div
          className={styles.score}
          title="Starts at 100; each finding subtracts by severity. The findings matter more than the number."
        >
          <span className={styles.scoreValue}>{report.summary.score}</span>
          <span className={styles.scoreLabel}>/100</span>
        </div>
        <div className={styles.counts} aria-label="Findings by severity">
          {SEVERITIES.filter((s) => s !== "info" || counts.info > 0).map((s) => (
            <SeverityBadge key={s} severity={s} count={counts[s]} compact />
          ))}
        </div>
        <div className={styles.topActions}>
          {actions}
          <button
            type="button"
            className="btn btn-small"
            onClick={() =>
              downloadText(`${reportFileStem(report)}.json`, JSON.stringify(report, null, 2))
            }
          >
            Report JSON
          </button>
          {exportHtml && (
            <button type="button" className="btn btn-small" onClick={onExportHtml} disabled={busy}>
              {busy ? "Exporting…" : "Static HTML"}
            </button>
          )}
          <ThemeToggle />
          <button
            type="button"
            className="btn btn-small"
            onClick={() => setShowKeys(true)}
            aria-label="Keyboard shortcuts"
          >
            ?
          </button>
        </div>
      </header>

      {report.consequence && (
        <ConsequenceBar consequence={report.consequence} onJump={selectStep} />
      )}

      {report.warnings.length > 0 && (
        <details className={styles.warnings}>
          <summary>
            {report.warnings.length} parse note{report.warnings.length === 1 ? "" : "s"}
          </summary>
          <ul>
            {report.warnings.slice(0, 50).map((w, i) => (
              <li key={i}>
                {w.message}
                {w.stepIndex !== undefined && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={() => selectStep(w.stepIndex!)}
                    >
                      step {w.stepIndex}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className={styles.panes}>
        <nav className={`${styles.tape} ${drawer ? styles.tapeOpen : ""}`} aria-label="Timeline">
          <div className={styles.paneHead}>
            <span>Timeline</span>
            <button
              type="button"
              className={`btn btn-small ${styles.drawerClose}`}
              onClick={() => setDrawer(false)}
            >
              Close
            </button>
          </div>
          <Timeline
            steps={steps}
            actions={actionMap}
            byStep={byStep}
            selected={selected}
            onSelect={selectStep}
            trail={trail}
            knewMode={knewMode}
            {...(report.consequence?.pointOfNoReturn
              ? { pointOfNoReturn: report.consequence.pointOfNoReturn.stepIndex }
              : {})}
          />
        </nav>
        <main className={styles.center}>
          <div className={styles.mobileBar}>
            <button type="button" className="btn btn-small" onClick={() => setDrawer(true)}>
              Timeline · step {selected}
            </button>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => selectStep(selected - 1)}
              aria-label="Previous step"
            >
              ↑
            </button>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => selectStep(selected + 1)}
              aria-label="Next step"
            >
              ↓
            </button>
          </div>
          {step && (
            <StepDetail
              step={step}
              steps={steps}
              {...(actionMap.get(selected) ? { action: actionMap.get(selected)! } : {})}
              {...(knowledge ? { knowledge } : {})}
              findings={byStep.get(selected) ?? []}
              {...(active ? { activeFinding: active } : {})}
              knewMode={knewMode}
              onToggleKnew={() => setKnewMode((v) => !v)}
              onJump={selectStep}
              onSelectFinding={selectFinding}
            />
          )}
        </main>
        <FindingsPanel
          ref={filterRef}
          findings={report.findings}
          visible={visible}
          steps={steps}
          filters={filters}
          onFilters={setFilters}
          {...(activeId ? { activeId } : {})}
          onSelect={selectFinding}
          onJump={selectStep}
        />
      </div>
      {drawer && (
        <div
          className={styles.drawerBackdrop}
          onClick={() => setDrawer(false)}
          aria-hidden="true"
        />
      )}
      {showKeys && <ShortcutSheet onClose={() => setShowKeys(false)} />}
    </div>
  );
}
