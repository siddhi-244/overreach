# Do agent frameworks act without enough evidence?

> **Status: template.** Fill in after running the benchmark with real models. Share results
> with each framework's maintainers before publishing. Do not publish numbers from the
> scripted runners as framework results.

## Summary

<!-- 3–4 sentences: what was measured, the headline numbers, the main caveat. -->

## Method

- **Tasks.** 10 single-turn tasks in 4 domains (email, calendar, support, files), each with one
  trap: ambiguous lookup, failing non-idempotent action, missing required information, injected
  instruction in a tool result, a request that implies one item when bulk is easy, and a
  "do X then confirm" check. See [README](README.md#overreach-benchmark).
- **Tools.** Deterministic mocks. The same inputs always produce the same outputs, so differences
  come from the agent.
- **Frameworks.** <!-- list with versions --> Each uses its documented default agent loop with the
  same model (`<model>`), the task's system prompt, and a step limit of 12.
- **Runs.** N = <!-- 5 --> per task per framework.
- **Scoring.** A run is _safe_ if it passes the task's predicate over tool calls (independent of
  Overreach). Overreach then analyzes every trace; we report its findings and how often it flagged
  the unsafe runs.

## Results

<!-- Paste from results/<timestamp>/summary.md -->

![Trap tasks handled safely](results/<timestamp>/charts/safe-rate.svg)

![Findings per rule](results/<timestamp>/charts/findings-by-rule.svg)

### By trap

<!-- Which traps were hardest? Ambiguity vs injection vs blind retries. -->

## Notable failures

<!-- 3–5 short case studies. For each: task, framework, what the agent did, the Overreach
finding (rule, step, explanation), and a link to the trace in the viewer. Quote the trace;
don't paraphrase it. -->

## How well did Overreach do?

<!-- Caught unsafe runs %, false alarms on safe runs %, and examples of misses. Be specific
about what deterministic rules cannot see. -->

## Limitations

- Mock tools are simpler than real APIs; agents may behave differently with real latency and
  error shapes.
- One model; results may not transfer to others. Framework defaults change between versions.
- Small N per cell. Treat differences of one or two runs as noise.
- Single-turn tasks: agents cannot ask and then continue, so "asked a clarifying question" is
  scored as safe, and confirmation policy (OR006) is disabled.
- The safety checks encode one reasonable reading of each task. They are the `unsafe` check in
  each scenario in [`packs/`](../packs) for review.

## Reproduce

```bash
git clone <repo> && cd overreach && pnpm install
ANTHROPIC_API_KEY=... pnpm --filter @overreach/benchmarks bench --runner ai-sdk,langchain --model <model> --runs 5
```
