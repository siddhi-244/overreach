/**
 * Entry for the self-contained viewer bundle (static HTML export and `overreach view`).
 * Reads the report embedded in the page and renders the same ReportView as the web app.
 */
import type { Report } from "@overreach/core";
import { createRoot } from "react-dom/client";
import { ReportView } from "@/components/report/ReportView";
import "@/app/globals.css";

const original = "<!doctype html>\n" + document.documentElement.outerHTML;
const data = document.getElementById("overreach-report")?.textContent;
const root = createRoot(document.getElementById("root")!);
if (!data) {
  root.render(<p style={{ padding: 24 }}>No report is embedded in this page.</p>);
} else {
  const report = JSON.parse(data) as Report;
  // `overreach view --step N` opens the page at `?step=N`.
  const asked = Number(new URLSearchParams(location.search).get("step") ?? NaN);
  const step =
    Number.isInteger(asked) && asked >= 0 && asked < (report.steps?.length ?? 0)
      ? asked
      : undefined;
  const finding =
    step === undefined ? undefined : report.findings.find((f) => f.stepIndex === step);
  root.render(
    <ReportView
      report={report}
      exportHtml={async () => original}
      {...(step !== undefined ? { initialStep: step } : {})}
      {...(finding ? { initialFindingId: finding.id } : {})}
    />,
  );
}
