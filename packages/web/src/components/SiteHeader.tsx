import Link from "next/link";
import { REPO_URL } from "@/lib/site";
import { Logo } from "./report/icons";
import styles from "./site.module.css";

export function SiteHeader() {
  return (
    <header className={styles.header}>
      <Link href="/" className={styles.brand}>
        <Logo />
        <span>Overreach</span>
      </Link>
      <nav className={styles.nav} aria-label="Main">
        <Link href="/incidents">Incidents</Link>
        <Link href="/analyze">Analyze</Link>
        <Link href="/compare">Compare</Link>
        <Link href="/#rules">Rules</Link>
        {REPO_URL && <a href={REPO_URL}>GitHub</a>}
      </nav>
    </header>
  );
}
