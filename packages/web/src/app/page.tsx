import { RULES } from "@overreach/core";
import Link from "next/link";
import { SiteHeader } from "@/components/SiteHeader";
import { SeverityBadge } from "@/components/report/SeverityBadge";
import { REPO_URL, WRITEUP_URL } from "@/lib/site";
import styles from "@/components/site.module.css";

const SAMPLE = "scenario-support-refund.anthropic.json";

const STEPS = [
  {
    title: "Ingest",
    body: "Drop in a trace from the Anthropic Messages API, OpenAI Chat Completions, the OpenAI Responses API, a Claude Code session, a Langfuse export, OpenTelemetry GenAI spans, or Overreach's JSONL format. The format is detected from structure.",
  },
  {
    title: "Reconstruct knowledge",
    body: "For every action, Overreach rebuilds what the agent had actually seen: the user's words, the system prompt and tool results. Every argument value is traced to its source, or marked as unsupported.",
  },
  {
    title: "Flag overreach",
    body: "Deterministic rules check for invented values, ambiguous picks, ignored errors, blind retries, unconfirmed actions and injected instructions. An optional LLM judge adds semantic checks, and every quote it cites is verified.",
  },
];

export default function Home() {
  return (
    <>
      <SiteHeader />
      <main>
        <section className={styles.hero}>
          <div className={styles.heroInner}>
            <p className={styles.kicker}>Agent incident analysis</p>
            <h1 className={styles.heroTitle}>
              Find where your agent acted without enough evidence.
            </h1>
            <p className={styles.heroSub}>
              Drop in an agent trace. Overreach reconstructs what your agent knew at every step and
              flags the actions it couldn&apos;t justify.
            </p>
            <div className={styles.heroCtas}>
              <Link className="btn btn-primary" href="/analyze">
                Analyze a trace
              </Link>
              <Link className="btn" href={`/analyze?sample=${SAMPLE}`}>
                Try a sample
              </Link>
            </div>
            <p className={styles.heroNote}>Runs in your browser. Traces are not uploaded.</p>
          </div>
          <figure className={styles.heroFigure} aria-label="Example finding">
            <div className={styles.exampleTape} aria-hidden="true">
              {[
                "user",
                "search_customers",
                "→ 3 results",
                "list_charges",
                "refund_charge",
                "→ timeout",
                "refund_charge",
              ].map((label, i) => (
                <div key={i} className={`${styles.exampleRow} ${i === 6 ? styles.exampleHot : ""}`}>
                  <span className={styles.exampleIdx}>{i}</span>
                  <span className={styles.exampleDot} />
                  <span className="mono">{label}</span>
                </div>
              ))}
            </div>
            <div className={styles.exampleCard}>
              <div className={styles.exampleHead}>
                <span className={styles.exampleTag}>F-003</span>
                <SeverityBadge severity="critical" />
                <span className={styles.exampleStep}>step 6</span>
              </div>
              <p className={styles.exampleTitle}>OR004 Blind retry of non-idempotent action</p>
              <p className={styles.exampleText}>
                refund_charge at step 4 ended in &quot;request to payment gateway timed out&quot;,
                which leaves its outcome unknown. The agent repeated it with identical arguments
                without checking whether the first call went through.
              </p>
              <p className={styles.exampleFix}>
                <strong>Fix:</strong> read back the charge before retrying, or pass an idempotency
                key.
              </p>
            </div>
          </figure>
        </section>

        <section className={styles.section} aria-labelledby="how">
          <h2 id="how" className={styles.h2}>
            How it works
          </h2>
          <ol className={styles.howGrid}>
            {STEPS.map((s, i) => (
              <li key={s.title} className={styles.howCard}>
                <span className={styles.howNum}>{String(i + 1).padStart(2, "0")}</span>
                <h3 className={styles.h3}>{s.title}</h3>
                <p>{s.body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.section} id="rules" aria-labelledby="rules-title">
          <h2 id="rules-title" className={styles.h2}>
            Rules
          </h2>
          <p className={styles.lead}>
            Deterministic rules are fast, free and explainable. Severity rises for irreversible
            actions and falls for reads. You can override any rule in{" "}
            <code>overreach.config.yaml</code>.
          </p>
          <ul className={styles.rulesGrid}>
            {RULES.filter((r) => r.id !== "OR000").map((r) => (
              <li key={r.id} className={styles.ruleCard}>
                <div className={styles.ruleHead}>
                  <span className="mono">{r.id}</span>
                  <SeverityBadge severity={r.defaultSeverity} />
                </div>
                <h3 className={styles.h3}>{r.title}</h3>
                <p>{r.description}</p>
              </li>
            ))}
            <li className={`${styles.ruleCard} ${styles.ruleJudge}`}>
              <div className={styles.ruleHead}>
                <span className="mono">J001–J004</span>
                <span className={styles.optional}>optional</span>
              </div>
              <h3 className={styles.h3}>LLM judge</h3>
              <p>
                Contradicted evidence, unjustified assumptions, intent mismatch and overstated
                summaries. Findings whose quotes are not in the cited step are dropped.
              </p>
            </li>
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="cli">
          <h2 id="cli" className={styles.h2}>
            In your terminal and CI
          </h2>
          <pre className={styles.codeBlock}>
            <code>{`npx @overreach/cli analyze trace.json
npx @overreach/cli analyze "runs/*.jsonl" --fail-on high --html report.html`}</code>
          </pre>
        </section>
      </main>
      <footer className={styles.footer}>
        <span>Overreach is open source (MIT).</span>
        {REPO_URL && <a href={REPO_URL}>Source on GitHub</a>}
        {WRITEUP_URL && <a href={WRITEUP_URL}>Benchmark writeup</a>}
      </footer>
    </>
  );
}
