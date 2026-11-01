import type { Severity, StepKind } from "@overreach/core";

type IconProps = { size?: number; className?: string };

/** Distinct shapes per severity so meaning never depends on color alone. */
export function SeverityIcon({
  severity,
  size = 12,
  className,
}: IconProps & { severity: Severity }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 12 12",
    className,
    "aria-hidden": true,
  } as const;
  const fill = `var(--sev-${severity})`;
  switch (severity) {
    case "critical":
      return (
        <svg {...common}>
          <rect x="1" y="1" width="10" height="10" rx="1.5" fill={fill} />
          <rect x="5.25" y="3" width="1.5" height="4" fill="var(--surface)" />
          <rect x="5.25" y="8" width="1.5" height="1.5" fill="var(--surface)" />
        </svg>
      );
    case "high":
      return (
        <svg {...common}>
          <path d="M6 1 L11.2 10.5 H0.8 Z" fill={fill} />
        </svg>
      );
    case "medium":
      return (
        <svg {...common}>
          <path d="M6 0.8 L11.2 6 L6 11.2 L0.8 6 Z" fill={fill} />
        </svg>
      );
    case "low":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="5" fill={fill} />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.2" fill="none" stroke={fill} strokeWidth="1.6" />
        </svg>
      );
  }
}

export function KindIcon({ kind, size = 14 }: IconProps & { kind: StepKind }) {
  const p = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    "aria-hidden": true,
  } as const;
  switch (kind) {
    case "system":
      return (
        <svg {...p}>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
          <path d="M5 6h6M5 8.5h6M5 11h3.5" />
        </svg>
      );
    case "user":
      return (
        <svg {...p}>
          <circle cx="8" cy="5.5" r="2.5" />
          <path d="M3 13.5c.8-2.6 2.7-3.8 5-3.8s4.2 1.2 5 3.8" />
        </svg>
      );
    case "assistant_text":
      return (
        <svg {...p}>
          <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />
        </svg>
      );
    case "tool_call":
      return (
        <svg {...p}>
          <path d="M3 8h7M7.5 4.5 11 8l-3.5 3.5" />
          <path d="M13 3v10" />
        </svg>
      );
    default:
      return (
        <svg {...p}>
          <path d="M13 8H6M8.5 4.5 5 8l3.5 3.5" />
          <path d="M3 3v10" />
        </svg>
      );
  }
}

/** Logo: a recorder timeline with one marker overshooting its boundary. */
export function Logo({ size = 22 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect x="0" y="0" width="32" height="32" rx="7" fill="var(--text)" />
      <path d="M6 16H26" stroke="var(--bg)" strokeWidth="2" strokeLinecap="round" />
      <path d="M22 7V25" stroke="var(--bg)" strokeWidth="1.5" strokeDasharray="2 2" opacity="0.7" />
      <circle cx="10" cy="16" r="2" fill="var(--bg)" />
      <circle cx="16" cy="16" r="2" fill="var(--bg)" />
      <circle cx="25" cy="16" r="3" fill="#E8590C" />
    </svg>
  );
}
