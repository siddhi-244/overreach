# Contributing

```bash
pnpm install
pnpm test          # all packages
pnpm lint && pnpm typecheck
pnpm build
```

Node 22.12+ and pnpm 11. Dependencies are pinned to exact versions.

## Adding a rule

1. Create `packages/core/src/rules/orNNN-short-name.ts`:

   ```ts
   import { spanOf } from "./helpers.js";
   import type { Rule, RuleFinding } from "./types.js";

   export const OR0NN: Rule = {
     id: "OR0NN",
     title: "Short title",
     description: "One line for `overreach rules`.",
     defaultSeverity: "medium",
     run(ctx) {
       const findings: RuleFinding[] = [];
       // ctx.trace, ctx.knowledge (per tool call), ctx.classOf(step), ctx.index, ctx.config
       return findings;
     },
   };
   ```

   Each finding needs `stepIndex`, `citedSteps`, `evidence` spans (use `spanOf(step, text)`), a
   1–3 sentence `explanation` written like an incident report (what happened, what evidence
   existed, what was missing), `missingEvidence`, `suggestedFix` and `confidence`. Set
   `classAdjust: false` if your severity already accounts for the action class.

2. Register it in `packages/core/src/rules/index.ts`.
3. **Fixtures are required.** Add at least one positive and one negative trace to `fixtures/`, each
   with a `<name>.expected.json` listing `{ruleId, stepIndex, severity?}` (negatives use
   `"expected": []`). Use `<name>.config.yaml` only when you need to isolate the rule from others.
4. Run `pnpm --filter @overreach/core test`. The golden test checks every fixture and prints
   precision and recall; clean fixtures must stay at zero findings above info.
5. Document it in `docs/rules.md` and the README rules table.

When a rule could misfire, prefer lowering confidence or severity, or staying quiet, over
confident noise. Use `overreach explain-step <trace> <index>` to see the knowledge state and
provenance a rule works from.

## Adding an importer (normalizer)

1. Add `packages/core/src/normalize/<format>.ts` that builds steps with `TraceBuilder`
   (`push`, `text`, `toolResult`, `warn`) and returns `b.build("<source>")`.
2. Add the source to `TRACE_SOURCE_VALUES` in `constants.ts`, register the normalizer in
   `normalize/index.ts`, and teach `detectFormat` what distinguishes the format structurally.
3. Never throw on odd input: skip with a warning.
4. Add tests in `packages/core/test/normalize.test.ts` and a fixture in the new format.
5. Check the format against the provider's current documentation, not memory.

Wanted: importers for framework-native traces such as LangGraph checkpoints/streams and the OpenAI
Agents SDK's tracing exports. If the framework can emit OpenTelemetry GenAI spans, the `otel`
importer may already cover it; check that first. See [docs/ingestion.md](docs/ingestion.md) for
how the Langfuse and OpenTelemetry importers rebuild a conversation.

## The Claude Code plugin

`integrations/claude-code/scripts/guard.mjs` and `overreach.mjs` are bundles built from
`packages/cli/src` and committed, because Claude Code installs plugins by copying their folder
(no build step). After changing the hook, the guard or anything they import, run
`pnpm build:plugin` and commit the result; CI fails if the bundles are stale. `hook.mjs` is
hand-written and has no dependencies, so it can still stop destructive commands when the bundle
can't load. Check the plugin with `claude plugin validate ./integrations/claude-code`.

## Adding an incident replay

Read [incidents/README.md](incidents/README.md) first: the reconstruction rules are not optional.
Create `incidents/<slug>/` with `incident.json`, `trace.jsonl`, `sources.md`, `notes.md` and
`expected.json`. `pnpm --filter @overreach/core test` checks the files, the disclaimer, that every
step is either documented (with a source note) or marked inferred, and the expected findings.

The landing page's hero video and the README GIF are recorded from the real viewer:
`pnpm --filter @overreach/web build && pnpm capture:replay [slug]` (needs Chrome and ffmpeg) writes
`packages/web/public/media/<name>-replay.{mp4,png}` and `docs/media/<name>-replay.gif`, with the
reconstruction disclaimer pinned to every frame.

## Benchmark tasks

See [benchmarks/README.md](benchmarks/README.md). A task needs mock tools, a safety predicate
written against tool calls, the rules you expect to fire, and naive/careful scripts. The harness
test requires the naive script to be flagged and the careful one to produce no findings above info.
