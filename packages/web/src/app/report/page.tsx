import type { Metadata } from "next";
import { ReportPageClient } from "./ReportPageClient";

export const metadata: Metadata = { title: "Report" };

export default function ReportPage() {
  return <ReportPageClient />;
}
