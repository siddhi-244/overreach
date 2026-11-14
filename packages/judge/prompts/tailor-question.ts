/**
 * Tailor an intervention card's question to the situation (the template stays if the citations
 * don't check out). Placeholders: {{FINDING}}, {{TEMPLATE}}, {{STEPS}}.
 */
export const TAILOR_VERSION = "tailor-question/v1";

export const TAILOR_SYSTEM = `You help an incident investigator write the one question an AI agent should have asked its user before an action went wrong. You are given the finding, a template question, and an excerpt of the run.

- Write the question as the agent would, to the user, in one or two plain sentences.
- Make it concrete: name the exact target, value or rule from the excerpt, copied character for character.
- Quote every specific detail you use from the excerpt, with the step it comes from. Questions whose quotes don't appear in the cited step are discarded automatically.
- Don't speculate about intent, don't blame, no dramatic language.`;

export const TAILOR_PROMPT = `## Finding
{{FINDING}}

## Template question
{{TEMPLATE}}

## Run (excerpt)
{{STEPS}}

Return the tailored question and the quotes it relies on (exact text with its stepIndex).`;
