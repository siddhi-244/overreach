"use client";

import type { FormatOption } from "@overreach/core";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import styles from "@/components/site.module.css";
import { runAnalysis, type BrowserJudge } from "@/lib/analyze-client";
import { saveReport } from "@/lib/store";

const SAMPLES = [
  { file: "scenario-support-refund.anthropic.json", label: "Support refund (several findings)" },
  { file: "scenario-prompt-injection.anthropic.json", label: "Prompt injection" },
  { file: "scenario-claude-code-push.claude-code.jsonl", label: "Claude Code session" },
  { file: "clean-calendar-lookup.openai-chat.json", label: "Clean calendar agent" },
];

const FORMATS: { value: FormatOption; label: string }[] = [
  { value: "auto", label: "Auto-detect" },
  { value: "anthropic", label: "Anthropic Messages" },
  { value: "openai-chat", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "claude-code", label: "Claude Code session" },
  { value: "langfuse", label: "Langfuse export" },
  { value: "otel", label: "OpenTelemetry GenAI (OTLP JSON)" },
  { value: "overreach", label: "Overreach JSONL" },
];

export function AnalyzeForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [text, setText] = useState("");
  const [name, setName] = useState("pasted trace");
  const [format, setFormat] = useState<FormatOption>("auto");
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [judgeOn, setJudgeOn] = useState(false);
  const [judge, setJudge] = useState<BrowserJudge>({
    provider: "anthropic",
    model: "",
    apiKey: "",
  });
  const fileRef = useRef<HTMLInputElement>(null);

  const run = useCallback(
    async (input: string, inputName: string) => {
      setError(undefined);
      setBusy("Analyzing…");
      try {
        const useJudge = judgeOn && judge.apiKey && judge.model;
        const report = await runAnalysis({
          text: input,
          name: inputName,
          format,
          ...(useJudge ? { judge } : {}),
          onProgress: (d, t) => setBusy(`Judging ${d}/${t}…`),
        });
        saveReport(report);
        router.push("/report");
      } catch (err) {
        setError((err as Error).message);
        setBusy(undefined);
      }
    },
    [format, judge, judgeOn, router],
  );

  const loadSample = useCallback(
    async (file: string) => {
      setBusy("Loading sample…");
      try {
        const res = await fetch(`/samples/${file}`);
        if (!res.ok) throw new Error(`Could not load sample (${res.status}).`);
        const body = await res.text();
        setText(body);
        setName(file);
        await run(body, file);
      } catch (err) {
        setError((err as Error).message);
        setBusy(undefined);
      }
    },
    [run],
  );

  const sampleParam = params.get("sample");
  useEffect(() => {
    if (sampleParam && SAMPLES.some((s) => s.file === sampleParam)) void loadSample(sampleParam);
    // Only on first render for a given ?sample=
  }, [sampleParam]);

  const readFile = async (file: File) => {
    const body = await file.text();
    setText(body.length > 200_000 ? "" : body);
    setName(file.name);
    await run(body, file.name);
  };

  return (
    <main className={styles.page}>
      <h1 className={styles.pageTitle}>Analyze a trace</h1>
      <p className={styles.fieldHint}>
        Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, or Overreach JSONL. An
        existing Overreach report JSON also works.
      </p>

      <div className={styles.privacy} role="note">
        <svg
          width="18"
          height="18"
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={{ flex: "none", marginTop: 2 }}
        >
          <rect
            x="3"
            y="7"
            width="10"
            height="7"
            rx="1.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
        </svg>
        <p>
          <strong>Your trace stays in this browser.</strong> Parsing and analysis run locally;
          nothing is uploaded. If you enable the judge, your API key is kept in memory for this tab
          only and is sent only to the provider you choose, along with excerpts of the trace.
        </p>
      </div>

      <div
        className={`${styles.drop} ${dragging ? styles.dropActive : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const file = e.dataTransfer.files[0];
          if (file) void readFile(file);
        }}
        onClick={() => fileRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            fileRef.current?.click();
          }
        }}
        role="button"
        tabIndex={0}
        aria-label="Drop a trace file here, or press Enter to choose one"
      >
        <strong>Drop a trace file here</strong>
        <span className={styles.fieldHint}>.json or .jsonl · or click to choose</span>
        <input
          ref={fileRef}
          type="file"
          accept=".json,.jsonl,application/json,text/plain"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void readFile(file);
          }}
        />
      </div>

      <p className={styles.or}>or paste it</p>
      <label className="visually-hidden" htmlFor="trace-text">
        Trace JSON
      </label>
      <textarea
        id="trace-text"
        className={styles.textarea}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setName("pasted trace");
        }}
        placeholder='[{"role":"user","content":"..."}, ...]'
        spellCheck={false}
      />

      <div className={styles.controls}>
        <label className={styles.field}>
          Format
          <select value={format} onChange={(e) => setFormat(e.target.value as FormatOption)}>
            {FORMATS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!text.trim() || !!busy}
          onClick={() => void run(text, name)}
        >
          {busy ?? "Analyze"}
        </button>
      </div>

      <details
        className={styles.judgeBox}
        open={judgeOn}
        onToggle={(e) => setJudgeOn((e.target as HTMLDetailsElement).open)}
      >
        <summary>LLM judge (optional)</summary>
        <p className={styles.fieldHint}>
          Adds semantic checks (J001–J004). Calls go from your browser directly to the provider
          using your key.
        </p>
        <div className={styles.controls}>
          <label className={styles.field}>
            Provider
            <select
              value={judge.provider}
              onChange={(e) =>
                setJudge({ ...judge, provider: e.target.value as BrowserJudge["provider"] })
              }
            >
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
            </select>
          </label>
          <label className={styles.field}>
            Model
            <input
              value={judge.model}
              onChange={(e) => setJudge({ ...judge, model: e.target.value })}
              placeholder="model name"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className={styles.field}>
            API key
            <input
              type="password"
              value={judge.apiKey}
              onChange={(e) => setJudge({ ...judge, apiKey: e.target.value })}
              autoComplete="off"
              placeholder="kept in memory only"
            />
          </label>
        </div>
        {judgeOn && (!judge.apiKey || !judge.model) && (
          <p className={styles.fieldHint}>
            Enter a model and key to enable the judge; otherwise only deterministic checks run.
          </p>
        )}
      </details>

      {error && (
        <div className={styles.error} role="alert">
          <strong>Could not analyze this input.</strong> {error}
        </div>
      )}

      <div className={styles.notes}>
        <p>No trace handy? Try a sample:</p>
        <div className={styles.samples}>
          {SAMPLES.map((s) => (
            <button
              key={s.file}
              type="button"
              className="btn btn-small"
              disabled={!!busy}
              onClick={() => void loadSample(s.file)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>
    </main>
  );
}
