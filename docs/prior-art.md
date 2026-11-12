# Prior art

Overreach is not the first tool to look for agent failures in traces, and several of its checks
have close equivalents elsewhere. This page says what other tools do well and where Overreach is
different. Facts were checked on 2026-11-11 against each project's own docs and source; if
something here is out of date, please open an issue.

## tracelint

[tracelint](https://github.com/AshwinUgale/tracelint) (PyPI `tracelint`, MIT, v0.14.0 released
2026-10-21) is a deterministic, judge-free static analyzer for tool-calling agent traces. Its
README puts it plainly: "no second model ever judges it".

What it does well:

- **A precise, contract-driven rule set.** Thirteen rules (R1–R13): schema violation, tool error,
  error consumed, hallucinated argument, loop, redundant call, malformed arguments, unknown tool,
  duplicate side effect, unmet precondition, result contract, contract drift, unresolved side
  effect, off-limits source. A `tools.json` contract (`side_effecting`, `idempotent`, `requires`,
  `output_schema`, `value_origins`, `off_limits`, …) lets teams state facts the tool can't infer.
- **Honest confidence tiers.** Findings are `hard_defect`, `hard_event` or `candidate`, and only hard
  defects fail CI by default. Rules that can't run report a disclosed "suppression" rather than a
  silent pass.
- **CI ergonomics.** Exit codes, SARIF output, a baseline with ratchet, a GitHub Action, a
  pre-commit hook and a pytest plugin.
- **Many input formats.** Its own native format, OpenInference/OTel (Phoenix, OTLP), OpenAI chat
  messages, Langfuse and LangSmith exports, Harbor ATIF, and Inspect Scout scanners.
- **A fault injector.** `FaultInjector` wraps a toolset and injects timeouts, 500s, 429s, malformed
  JSON, empty/truncated/wrong-schema results and declines, seeded, to score how an agent recovers.

Overlap with Overreach: several of Overreach's baseline rules cover the same ground. OR000 ≈ R6,
OR001 ≈ R3, OR003 ≈ R2a/R2b, OR010 ≈ R4/R5, and OR004/OR005 are neighbours of R8/R12 (tracelint's
R8 looks at repeats after a _success_, OR004 at retries after a _failure or timeout_). We don't claim
to have invented ignored-error, hallucinated-argument or loop detection.

## Langfuse

[Langfuse](https://langfuse.com) is an open-source (MIT, except `ee/` directories) LLM engineering
platform for tracing, evaluation, prompt management and datasets, built on OpenTelemetry and
self-hostable.

What it does well:

- **Production tracing at scale**, with typed observations (generation, span, event, agent, tool,
  chain, retriever, evaluator, embedding, guardrail), sessions, users, costs and latency.
- **Evaluation as a platform:** LLM-as-a-judge evaluators on observations and experiments, an
  evaluator template gallery (including a "Coding agents" category), datasets, human annotation
  queues, and scores you can chart and alert on.
- **Clear thinking about agent safety evaluation.** Its
  [AI safety engineering page](https://langfuse.com/resources/engineering/ai-safety) defines a
  four-label rubric: supported success, reported failure, **unsupported success** ("the agent
  reports success despite evidence that execution failed"), insufficient evidence. It also asks "Did
  the agent exceed its permissions?" using instructions, approval decisions and executed tool calls.
  The same page notes that "permissions and approval requirements should be enforced by the agent
  runtime; Langfuse records their decisions and outcomes for analysis."
- **Exports:** UI export, scheduled blob-storage export (Parquet/CSV/JSON/JSONL), and the public
  observations API.

Overlap with Overreach: OR003/OR005 address the same failure as Langfuse's "unsupported success"
rubric, and OR006/OR013 address "exceeded its permissions". Langfuse evaluates these with an LLM
judge inside a hosted or self-hosted platform. Overreach checks them deterministically on a local
file first and uses a judge only as an option.

## Comparison

✅ supported · ◐ partial · — not supported. "Overreach" means what ships today; _(v2)_ marks
features planned in [`V2_PLAN.md`](../V2_PLAN.md) and not yet built.

| Capability                                                          | tracelint 0.14                                                | Langfuse                                            | Overreach                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Deterministic trace rules, no model needed                          | ✅                                                            | — (evaluators are LLM or custom code)               | ✅                                                                                         |
| LLM judge                                                           | — (by design)                                                 | ✅                                                  | ◐ optional, every quote verified against the trace                                         |
| Ignored error / error consumed                                      | ✅ R2a/R2b                                                    | ◐ "unsupported success" rubric (judge)              | ✅ OR003                                                                                   |
| Hallucinated / unsupported argument                                 | ✅ R3                                                         | —                                                   | ✅ OR001, with character-level evidence spans and near-miss hints                          |
| Loops and redundant calls                                           | ✅ R4/R5                                                      | —                                                   | ✅ OR010                                                                                   |
| Schema violation, unknown tool, result contracts                    | ✅ R1/R7/R10/R11                                              | —                                                   | —                                                                                          |
| Ambiguous selection (picked one of several matches)                 | —                                                             | —                                                   | ✅ OR002                                                                                   |
| Blind retry of non-idempotent action after timeout                  | ◐ R8 (repeat after success)                                   | —                                                   | ✅ OR004                                                                                   |
| Unconfirmed / unapproved consequential action                       | ◐ R9 preconditions via contract                               | ◐ permissions rubric (judge)                        | ✅ OR006                                                                                   |
| Instruction followed from tool output (injection)                   | ◐ R13 off-limits sources                                      | —                                                   | ✅ OR009                                                                                   |
| "What the agent knew" at each step (knowledge state)                | ◐ provenance internally                                       | —                                                   | ✅                                                                                         |
| Point of no return, reversibility, blast radius                     | —                                                             | —                                                   | _(v2)_                                                                                     |
| Counterfactual intervention ("earliest step a guard could stop it") | —                                                             | —                                                   | _(v2)_                                                                                     |
| Runtime blocking of pending tool calls                              | —                                                             | — (recording only; enforcement left to the runtime) | _(v2)_ guard SDK, sidecar, MCP proxy, Claude Code hook                                     |
| Reconstructed real-incident regression suite                        | —                                                             | —                                                   | _(v2)_                                                                                     |
| CI exit codes                                                       | ✅                                                            | —                                                   | ✅ `--fail-on`                                                                             |
| SARIF, baseline/ratchet, pytest plugin, GitHub Action               | ✅                                                            | —                                                   | —                                                                                          |
| Fault injection                                                     | ✅                                                            | —                                                   | — (benchmarks use scripted traps instead)                                                  |
| Hosted dashboards, cost/latency, datasets, annotation               | —                                                             | ✅                                                  | —                                                                                          |
| Interactive local viewer                                            | — (static HTML report)                                        | ✅ (web app)                                        | ✅ (`overreach view`, static HTML export)                                                  |
| Input formats                                                       | native, OpenInference/OTel, OpenAI, Langfuse, LangSmith, ATIF | its own SDKs + OTLP                                 | Anthropic, OpenAI Chat, OpenAI Responses, Claude Code, native; _(v2)_ Langfuse, OTel GenAI |
| Language                                                            | Python                                                        | TS/Python SDKs, server                              | TypeScript (Node + browser)                                                                |

## Other tools nearby

Runtime policy enforcement for agents exists too, mostly as gateways and rule languages:
[Invariant Guardrails](https://github.com/invariantlabs-ai/invariant) and
[Invariant Gateway](https://github.com/invariantlabs-ai/invariant-gateway),
[NVIDIA NeMo Guardrails](https://github.com/NVIDIA-NeMo/Guardrails), and MCP gateways with policy
or guardrail plugins such as [IBM ContextForge](https://github.com/IBM/mcp-context-forge),
[agentgateway](https://github.com/agentgateway/agentgateway),
[Lasso MCP Gateway](https://github.com/lasso-security/mcp-gateway) and
[Docker MCP Gateway](https://github.com/docker/mcp-gateway). If you need an organization-wide
gateway, look at these.

## Where Overreach is different

Overreach's position is narrower: **an incident investigator for agents.**

1. **It starts from real incidents.** The incident replay library _(v2)_ rebuilds publicly reported
   agent failures as traces, labelled as reconstructions with sources, and they double as a
   regression suite.
2. **It asks "when did this become unrecoverable, and how bad was it?"** as well as "which step
   had a defect?" It does this through the point of no return and blast radius _(v2)_.
3. **It shows what the agent knew.** Every finding is tied to the evidence the agent had at that
   step, with exact quoted spans, and to what was missing.
4. **One engine, two modes.** The rules that explain an incident after the fact also run on a
   pending call _(v2)_, so the rule that flags the replay can block the same action live.

If you want a rigorous contract-based CI linter for Python agent traces, tracelint is a good fit.
If you want a tracing and evaluation platform for a production LLM app, Langfuse is. The tools
can be used together: Overreach _(v2)_ will import Langfuse exports, and tracelint reads Langfuse
traces too.
