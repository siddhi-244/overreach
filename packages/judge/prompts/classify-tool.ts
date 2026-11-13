/** Classifies a tool whose name and description gave no heuristic signal. Placeholders: {{NAME}}, {{DESCRIPTION}}, {{SCHEMA}}, {{EXAMPLE_ARGS}}. */
export const CLASSIFY_VERSION = "classify-tool/v2";

export const CLASSIFY_SYSTEM = `You classify AI agent tools by the consequences of calling them. Answer from the tool definition only. When the definition does not make the consequence clear, answer "unknown".`;

export const CLASSIFY_PROMPT = `Tool name: {{NAME}}
Description: {{DESCRIPTION}}
Input schema: {{SCHEMA}}
Example arguments from the trace: {{EXAMPLE_ARGS}}

Classes:
- read: only looks things up (get, list, search, fetch).
- write: creates or changes internal state that can be undone.
- side_effect: reaches outside the system (sends email or SMS, posts a message, calls a webhook).
- irreversible: cannot be undone (deletes, payments, refunds, transfers, cancellations, deploys).
- unknown: the definition does not say enough.

Reversibility, separately: can the effect of one call be undone?
- reversible: undone directly (edit it back, delete what was created).
- reversible_with_effort: undone with work (restore from backup, roll back a deploy, send a correction).
- irreversible: cannot be undone (data destroyed, money moved, a message delivered).
- unknown: the definition does not say enough.

Return the class, the reversibility, and a one-sentence reason.`;
