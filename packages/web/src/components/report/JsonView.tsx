"use client";

import { useState, type ReactNode } from "react";
import styles from "./report.module.css";

export interface ValueMark {
  className: string;
  title: string;
}

/**
 * Pretty JSON with optional marks on leaf values (keyed by path like `to[0]` or `meta.id`) and
 * collapsible objects/arrays.
 */
export function JsonView({
  value,
  marks,
  collapsedDepth = 3,
}: {
  value: unknown;
  marks?: Map<string, ValueMark>;
  collapsedDepth?: number;
}) {
  return (
    <pre className={styles.json}>
      <Node value={value} path="" depth={0} marks={marks} collapsedDepth={collapsedDepth} />
    </pre>
  );
}

function Leaf({ value, mark }: { value: unknown; mark?: ValueMark }) {
  const text = JSON.stringify(value);
  const cls =
    typeof value === "string" ? styles.jStr : typeof value === "number" ? styles.jNum : styles.jLit;
  if (!mark) return <span className={cls}>{text}</span>;
  return (
    <span
      className={`${cls} ${mark.className}`}
      title={mark.title}
      tabIndex={0}
      aria-label={`${text}. ${mark.title}`}
    >
      {text}
    </span>
  );
}

function Node({
  value,
  path,
  depth,
  marks,
  collapsedDepth,
}: {
  value: unknown;
  path: string;
  depth: number;
  marks?: Map<string, ValueMark>;
  collapsedDepth: number;
}): ReactNode {
  const [open, setOpen] = useState(depth < collapsedDepth);
  if (value === null || typeof value !== "object")
    return <Leaf value={value} {...(marks?.get(path) ? { mark: marks.get(path)! } : {})} />;
  const isArray = Array.isArray(value);
  const entries: [string, unknown][] = isArray
    ? (value as unknown[]).map((v, i) => [String(i), v])
    : Object.entries(value as Record<string, unknown>);
  const [o, c] = isArray ? ["[", "]"] : ["{", "}"];
  if (entries.length === 0) return <span>{o + c}</span>;
  const pad = "  ".repeat(depth + 1);
  return (
    <>
      <button
        type="button"
        className={styles.jToggle}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={open ? "Collapse" : "Expand"}
      >
        {o}
      </button>
      {open ? (
        <>
          {"\n"}
          {entries.map(([k, v], i) => {
            const childPath = isArray ? `${path}[${k}]` : path ? `${path}.${k}` : k;
            return (
              <span key={k}>
                {pad}
                {!isArray && <span className={styles.jKey}>{JSON.stringify(k)}</span>}
                {!isArray && ": "}
                <Node
                  value={v}
                  path={childPath}
                  depth={depth + 1}
                  marks={marks}
                  collapsedDepth={collapsedDepth}
                />
                {i < entries.length - 1 ? "," : ""}
                {"\n"}
              </span>
            );
          })}
          {"  ".repeat(depth)}
          {c}
        </>
      ) : (
        <span className={styles.jCollapsed}>
          {` ${entries.length} ${isArray ? "items" : "keys"} `}
          {c}
        </span>
      )}
    </>
  );
}
