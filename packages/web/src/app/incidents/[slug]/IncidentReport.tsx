"use client";

import type { Report } from "@overreach/core";
import { useEffect, useState } from "react";
import { ReportView } from "@/components/report/ReportView";

/** The normal report view, embedded in the incident page, opening on the first flag, with Replay. */
export function IncidentReport({
  report,
  openAt,
  findingId,
}: {
  report: Report;
  openAt: number;
  findingId?: string | undefined;
}) {
  // `?replay` in the URL starts the replay on load (for links and recordings).
  const [autoplay, setAutoplay] = useState<boolean | undefined>(undefined);
  useEffect(() => setAutoplay(new URLSearchParams(window.location.search).has("replay")), []);
  if (autoplay === undefined) return null;
  return (
    <ReportView
      autoplay={autoplay}
      report={report}
      homeHref="/"
      embedded
      replayable
      initialStep={openAt}
      {...(findingId ? { initialFindingId: findingId } : {})}
    />
  );
}
