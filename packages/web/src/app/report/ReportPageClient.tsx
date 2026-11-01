"use client";

import type { Report } from "@overreach/core";
import Link from "next/link";
import { useEffect, useState } from "react";
import { ReportView } from "@/components/report/ReportView";
import { SiteHeader } from "@/components/SiteHeader";
import styles from "@/components/site.module.css";
import { exportStandaloneHtml } from "@/lib/export-html";
import { loadReport } from "@/lib/store";

export function ReportPageClient() {
  const [report, setReport] = useState<Report | null | undefined>(undefined);
  useEffect(() => setReport(loadReport() ?? null), []);

  if (report === undefined) return null;
  if (report === null) {
    return (
      <>
        <SiteHeader />
        <main className={styles.page}>
          <h1 className={styles.pageTitle}>No report loaded</h1>
          <p>Reports live only in this browser tab. Analyze a trace to see one here.</p>
          <Link className="btn btn-primary" href="/analyze">
            Analyze a trace
          </Link>
        </main>
      </>
    );
  }
  return (
    <ReportView
      report={report}
      homeHref="/"
      exportHtml={() => exportStandaloneHtml(report)}
      actions={
        <Link className="btn btn-small" href="/analyze">
          New trace
        </Link>
      }
    />
  );
}
