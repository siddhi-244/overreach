import type { Severity } from "@overreach/core";
import { SEVERITY_LABEL } from "@/lib/report-utils";
import { SeverityIcon } from "./icons";
import styles from "./report.module.css";

export function SeverityBadge({
  severity,
  count,
  compact,
}: {
  severity: Severity;
  count?: number;
  compact?: boolean;
}) {
  return (
    <span className={`${styles.sevBadge} ${styles[`sev_${severity}`]}`} data-severity={severity}>
      <SeverityIcon severity={severity} />
      {compact ? (
        <span className="visually-hidden">{SEVERITY_LABEL[severity]}</span>
      ) : (
        SEVERITY_LABEL[severity]
      )}
      {count !== undefined && <span className={styles.sevCount}>{count}</span>}
    </span>
  );
}
