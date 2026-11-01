import type { Metadata } from "next";
import { Suspense } from "react";
import { SiteHeader } from "@/components/SiteHeader";
import { AnalyzeForm } from "./AnalyzeForm";

export const metadata: Metadata = { title: "Analyze a trace" };

export default function AnalyzePage() {
  return (
    <>
      <SiteHeader />
      <Suspense>
        <AnalyzeForm />
      </Suspense>
    </>
  );
}
