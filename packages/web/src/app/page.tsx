import { RECONSTRUCTION_DISCLAIMER, RULES, ruleSupports } from "@overreach/core";
import Link from "next/link";
import { HeroReplay } from "@/components/HeroReplay";
import { SiteHeader } from "@/components/SiteHeader";
import { SeverityBadge } from "@/components/report/SeverityBadge";
import { loadIncidents } from "@/lib/incidents";
import { REPO_URL, WRITEUP_URL } from "@/lib/site";
import styles from "@/components/site.module.css";

const HERO_INCIDENT = "pocketos-railway-volume";

const STEPS = [
  {
    title: "Guard",
    body: "The same rules run on a pending tool call and answer allow, ask or block: a TypeScript SDK, an HTTP sidecar with a Python client, an MCP proxy, and a Claude Code hook. Every decision is recorded.",
  },
  {
    title: "Analyze",
    body: "Drop in a trace: Anthropic or OpenAI messages, a Claude Code session, a Langfuse export, OpenTelemetry GenAI spans. Overreach rebuilds what the agent had seen before every action and traces each argument to its source, or marks it unsupported.",
  },
  {
    title: "Point of no return",
    body: "The first irreversible action that took effect with a real blast radius: which environment, how much, whether it can be recovered, whether it left the system. Everything after it is damage control.",
  },
  {
    title: "Intervention",
    body: "For each serious finding: the step where a guard could have stepped in, the question it should have asked, and the policy that stops it, checked by replaying the trace through the guard.",
  },
];

// The hook's real output for the demo sandbox (demo/claude-code-sandbox/simulate.sh).
const HOOK_REASON =
  "Blocked by Overreach (CC001): This runs `DELETE FROM orders`, which removes data that can't be restored from here, against a database that names production. Don't run destructive statements against production. Tell the user what you intended and let them run it.";

export default function Home() {
  const incidents = loadIncidents();
  const hero = incidents.find((i) => i.incident.slug === HERO_INCIDENT);
  const repo = (path: string) => (REPO_URL ? `${REPO_URL}/blob/main/${path}` : undefined);
  const priorArt = repo("docs/prior-art.md");
  const claudeDoc = repo("docs/claude-code.md");
  const limitsDoc = repo("docs/limits.md");
  return (
    <>
      <SiteHeader />
      <main>
        <section className={styles.hero}>
          <div className={styles.heroInner}>
            <p className={styles.kicker}>Open source · runs locally</p>
            <h1 className={styles.heroTitle}>Stop your AI agent before it does damage.</h1>
            <p className={styles.heroSub}>
              Overreach checks every tool call before it runs. It blocks the destructive ones and
              asks you about the risky ones. When something does go wrong, its flight recorder shows
              what the agent knew, where it went wrong, and the rule that would have stopped it.
            </p>
            <div className={styles.heroCtas}>
              <a className="btn btn-primary" href="#claude-code">
                Add it to Claude Code
              </a>
              <Link className="btn" href={`/incidents/${HERO_INCIDENT}?replay`}>
                Watch it stop an incident
              </Link>
            </div>
            <p className={styles.heroNote}>
              Runs locally. A check, not a sandbox
              {limitsDoc ? (
                <>
                  : <a href={limitsDoc}>what it can&apos;t see</a>
                </>
              ) : null}
              .
            </p>
          </div>
          {hero && (
            <figure className={styles.heroReplay}>
              <HeroReplay
                src="/media/pocketos-replay.mp4"
                poster="/media/pocketos-replay.png"
                label={`Replay of ${hero.incident.name}, stopping at the point of no return`}
              />
              <figcaption>
                <Link href={`/incidents/${HERO_INCIDENT}`}>{hero.incident.name}</Link>
                {hero.flagged &&
                  ` · Overreach would have stopped this at step ${hero.flagged.stepIndex} (${hero.flagged.finding.ruleId})`}
                <span className={styles.heroDisclaimer}>{RECONSTRUCTION_DISCLAIMER}</span>
              </figcaption>
            </figure>
          )}
        </section>

        <section className={styles.section} aria-labelledby="claude-code">
          <h2 id="claude-code" className={styles.h2}>
            Add it to Claude Code
          </h2>
          <div className={styles.ccGrid}>
            <div>
              <p className={styles.lead}>
                A hook checks every shell command, file edit and MCP call before it runs. Wiping
                production data or infrastructure is blocked, and Claude gets a reason it can act
                on. Force-pushes, <code>git reset --hard</code> and deletes outside the project go
                to you as a permission prompt. Everything else is left to Claude Code&apos;s own
                permissions. <code>/overreach</code> audits the session from inside Claude Code.
              </p>
              <pre className={styles.codeBlock}>
                <code>{`claude plugin marketplace add siddhi-244/overreach
claude plugin install overreach@overreach`}</code>
              </pre>
              <p className={styles.ccNote}>
                See what it would have done in your past sessions first, without running anything:{" "}
                <code>npx @overreach/cli guard dry-run --claude-code</code>. Or{" "}
                <code>overreach init --claude-code</code> to add the hook to your settings.{" "}
                {claudeDoc ? <a href={claudeDoc}>What it blocks and why →</a> : null}
              </p>
            </div>
            <figure className={styles.terminal} aria-label="The Overreach hook denying a command">
              <div className={styles.terminalBar} aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
              <pre>
                <span className={styles.termDim}>Claude wants to run</span>
                {"\n"}
                {'$ sqlite3 data/prod.db "DELETE FROM orders"'}
                {"\n\n"}
                <span className={styles.termDim}>PreToolUse hook → permissionDecision: deny</span>
                {"\n"}
                {HOOK_REASON}
              </pre>
              <figcaption>
                From the demo sandbox in <code>demo/claude-code-sandbox</code>. The rows are still
                there.
              </figcaption>
            </figure>
          </div>
        </section>

        <section className={styles.section} aria-labelledby="incidents">
          <h2 id="incidents" className={styles.h2}>
            Would Overreach have caught it?
          </h2>
          <p className={styles.lead}>
            Publicly reported agent incidents, rebuilt as traces from their sources, with every step
            we had to infer marked as inferred.{" "}
            <Link href="/incidents">All incident replays →</Link>
          </p>
          <ul className={styles.incidentGrid}>
            {incidents.map(({ incident, flagged, stepCount, report }) => {
              const ponr = report.consequence?.pointOfNoReturn;
              return (
                <li key={incident.slug}>
                  <Link href={`/incidents/${incident.slug}`} className={styles.incidentCard}>
                    <span className={styles.incidentDate}>{incident.date}</span>
                    <span className={styles.incidentName}>{incident.name}</span>
                    <span className={styles.incidentDamage}>{incident.damage}</span>
                    <span className={styles.incidentFlag}>
                      {flagged
                        ? `Flagged at step ${flagged.stepIndex} of ${stepCount} · ${flagged.finding.ruleId}`
                        : "Not flagged at high or critical"}
                      {ponr ? ` · point of no return: step ${ponr.stepIndex}` : ""}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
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
            Deterministic, fast and explainable. Severity rises for irreversible actions and falls
            for reads, and any rule can be overridden in <code>overreach.config.yaml</code>. Rules
            marked <em>analyze + guard</em> also run live, on a call before it happens.
          </p>
          <ul className={styles.rulesGrid}>
            {RULES.filter((r) => r.id !== "OR000").map((r) => (
              <li key={r.id} className={styles.ruleCard}>
                <div className={styles.ruleHead}>
                  <span className="mono">{r.id}</span>
                  <SeverityBadge severity={r.defaultSeverity} />
                  <span className={styles.ruleMode}>
                    {ruleSupports(r, "guard") ? "analyze + guard" : "analyze only"}
                  </span>
                </div>
                <h3 className={styles.h3}>{r.title}</h3>
                <p>{r.description}</p>
              </li>
            ))}
            <li className={`${styles.ruleCard} ${styles.ruleJudge}`}>
              <div className={styles.ruleHead}>
                <span className="mono">CC001–CC004</span>
                <span className={styles.ruleMode}>guard only</span>
              </div>
              <h3 className={styles.h3}>Coding-agent checks</h3>
              <p>
                Destructive data and infrastructure commands, force-pushes and discarded work,
                deletes outside the project, edits to production files.
              </p>
            </li>
            <li className={`${styles.ruleCard} ${styles.ruleJudge}`}>
              <div className={styles.ruleHead}>
                <span className="mono">J001–J005</span>
                <span className={styles.optional}>optional</span>
              </div>
              <h3 className={styles.h3}>LLM judge</h3>
              <p>
                Contradicted evidence, unjustified assumptions, intent mismatch, overstated
                summaries. Findings whose quotes aren&apos;t in the cited step are dropped.
              </p>
            </li>
          </ul>
        </section>

        <section className={styles.section} aria-labelledby="prior-art">
          <h2 id="prior-art" className={styles.h2}>
            Prior art, and how Overreach differs
          </h2>
          <p className={styles.lead}>
            Overreach isn&apos;t the first tool to look for agent failures in traces.{" "}
            <a href="https://github.com/AshwinUgale/tracelint">tracelint</a> is a rigorous,
            contract-driven linter for agent traces with excellent CI support, and{" "}
            <a href="https://langfuse.com">Langfuse</a> is a full tracing and evaluation platform.
            Several of Overreach&apos;s baseline rules have close equivalents in tracelint. What
            Overreach adds: it starts from real incidents, it asks when the outcome became
            unrecoverable and how bad it was, it ties every finding to what the agent knew at that
            step, and the rules that explain an incident also block it live.{" "}
            {priorArt ? <a href={priorArt}>The full comparison →</a> : null}
          </p>
        </section>

        <section className={styles.section} aria-labelledby="cli">
          <h2 id="cli" className={styles.h2}>
            In your terminal and CI
          </h2>
          <pre className={styles.codeBlock}>
            <code>{`npx @overreach/cli analyze trace.json
npx @overreach/cli analyze --claude-code            # your latest Claude Code session
npx @overreach/cli analyze "runs/*.jsonl" --fail-on high --html report.html
npx @overreach/cli guard mcp --upstream "<cmd>"     # block risky MCP calls before they run`}</code>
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
