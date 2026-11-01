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
  root.render(<ReportView report={report} exportHtml={async () => original} />);
}
