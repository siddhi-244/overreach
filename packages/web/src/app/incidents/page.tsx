import { RECONSTRUCTION_DISCLAIMER } from "@overreach/core";
import type { Metadata } from "next";
import Link from "next/link";
import { SiteHeader } from "@/components/SiteHeader";
import styles from "@/components/site.module.css";
import { loadIncidents } from "@/lib/incidents";

export const metadata: Metadata = {
  title: "Incident replays",
  description:
    "Publicly reported AI agent incidents, rebuilt as traces. Would Overreach have caught them?",
};

export default function IncidentsPage() {
  const incidents = loadIncidents();
  return (
    <>
      <SiteHeader />
      <main className={styles.page}>
        <p className={styles.kicker}>Incident replays</p>
        <h1 className={styles.pageTitle}>Would Overreach have caught it?</h1>
        <p className={styles.lede}>
          Publicly reported AI agent incidents, rebuilt as traces from the sources, with every step
          we had to infer marked as inferred. Each replay shows the moment Overreach flags it and
          the point of no return.
        </p>
        <p className={styles.disclaimer}>{RECONSTRUCTION_DISCLAIMER}</p>
        <ul className={styles.incidentGrid}>
          {incidents.map(({ incident, flagged, stepCount }) => (
            <li key={incident.slug}>
              <Link href={`/incidents/${incident.slug}`} className={styles.incidentCard}>
                <span className={styles.incidentDate}>{incident.date}</span>
                <span className={styles.incidentName}>{incident.name}</span>
                <span className={styles.incidentSummary}>{incident.summary}</span>
                <span className={styles.incidentDamage}>{incident.damage}</span>
                <span className={styles.incidentFlag}>
                  {flagged
                    ? `Overreach flags it at step ${flagged.stepIndex} of ${stepCount} · ${flagged.finding.ruleId} ${flagged.finding.title}`
                    : "Not flagged at high or critical"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
