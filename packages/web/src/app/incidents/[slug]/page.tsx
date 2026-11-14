import { RECONSTRUCTION_DISCLAIMER } from "@overreach/core";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { SiteHeader } from "@/components/SiteHeader";
import styles from "@/components/site.module.css";
import { loadIncidentBySlug, loadIncidents } from "@/lib/incidents";
import { REPO_URL } from "@/lib/site";
import { IncidentReport } from "./IncidentReport";

export const dynamicParams = false;

export function generateStaticParams() {
  return loadIncidents().map((i) => ({ slug: i.incident.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const data = loadIncidentBySlug((await params).slug);
  return data ? { title: data.incident.name, description: data.incident.summary } : {};
}

export default async function IncidentPage({ params }: { params: Promise<{ slug: string }> }) {
  const data = loadIncidentBySlug((await params).slug);
  if (!data) notFound();
  const { incident, report, flagged, stepCount } = data;
  const ponr = report.consequence?.pointOfNoReturn;
  const issueHref = REPO_URL
    ? `${REPO_URL}/issues/new?title=${encodeURIComponent(`Incident replay: ${incident.slug}`)}`
    : undefined;
  return (
    <>
      <SiteHeader />
      <main>
        <section className={styles.brief}>
          <Link href="/incidents" className={styles.backLink}>
            ← All incident replays
          </Link>
          <p className={styles.kicker}>
            {incident.date} · {incident.agent}
          </p>
          <h1 className={styles.pageTitle}>{incident.name}</h1>
          <p className={styles.disclaimer}>
            {RECONSTRUCTION_DISCLAIMER} Inferred steps have a dashed outline.
          </p>
          {incident.brief.map((p, i) => (
            <p key={i} className={styles.briefText}>
              {p}
            </p>
          ))}
          <p className={styles.briefFlag}>
            {flagged
              ? `Overreach flags it at step ${flagged.stepIndex} of ${stepCount} (${flagged.finding.ruleId} ${flagged.finding.title}).`
              : "Overreach does not flag this replay at high or critical."}{" "}
            {ponr
              ? `Point of no return: step ${ponr.stepIndex}. Blast radius: ${ponr.blastRadius.level} (${ponr.blastRadius.summary}).`
              : report.consequence?.summary}
          </p>
        </section>
        <div className={styles.incidentReport}>
          <IncidentReport
            report={report}
            openAt={flagged?.stepIndex ?? 0}
            findingId={flagged?.finding.id}
          />
        </div>
        <footer className={styles.incidentFooter}>
          {incident.contested.length > 0 && (
            <>
              <h2>Contested</h2>
              <ul>
                {incident.contested.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </>
          )}
          <h2>Sources</h2>
          <ul>
            {incident.sources.map((s) => (
              <li key={s.url}>
                {s.publisher}, {s.date}: <a href={s.url}>{s.title}</a>
              </li>
            ))}
          </ul>
          <p className={styles.disclaimer}>{RECONSTRUCTION_DISCLAIMER}</p>
          <p>
            Found a mistake?{" "}
            {issueHref ? (
              <a href={issueHref}>Open an issue.</a>
            ) : (
              "Open an issue on the project's repository."
            )}
          </p>
        </footer>
      </main>
    </>
  );
}
