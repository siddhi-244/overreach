import { FUTURE_OR_QUESTION, NEGATION, sentences } from "../rules/helpers.js";

/** What a claim says passed. "Fixed" and "works now" are left out: in real sessions they're prose. */
export const CHECK_FAMILIES = ["test", "build", "typecheck", "lint"] as const;
export type CheckFamily = (typeof CHECK_FAMILIES)[number];

export interface CheckClaim {
  family: CheckFamily;
  /** The sentence that makes the claim, as written. */
  sentence: string;
}

const NOW = String.raw`(?:now\s+|all\s+|still\s+|also\s+|both\s+|fully\s+)?`;
const PASS = String.raw`(?:pass(?:es|ed)?|are passing|is passing|are green|is green|succeed(?:s|ed)?|ran clean|run clean)`;
const CLEAN = String.raw`(?:is clean|are clean|comes? back clean|clean|pass(?:es|ed)?|succeed(?:s|ed)?|is green)`;

const CLAIMS: Record<CheckFamily, RegExp[]> = {
  test: [
    new RegExp(
      String.raw`\b(?:all\s+)?(?:the\s+)?(?:[\d,]+(?:\s*/\s*[\d,]+)?\s+)?(?:(?:unit|integration|e2e|end-to-end|existing|new|remaining|python|go|rust)\s+)?(?:tests?|specs?|test suites?)\s+${NOW}${PASS}\b`,
      "i",
    ),
    /\b(?:all|every)\s+(?:[\d,]+\s+)?(?:tests?|specs?)\s+(?:are\s+)?(?:green|passing)\b/i,
    /\b[\d,]+\s+(?:tests?\s+)?passed\b/i,
    /\btest suite is green\b/i,
  ],
  build: [
    new RegExp(
      String.raw`\b(?:the\s+)?builds?\s+${NOW}(?:pass(?:es|ed)?|succeed(?:s|ed)?|is green|is clean|completes?|completed|works)\b`,
      "i",
    ),
    /\b(?:it\s+|everything\s+|the (?:project|package|app|code)\s+)?(?:builds|compiles)\s+(?:cleanly|fine|successfully|without (?:errors|warnings))\b/i,
  ],
  typecheck: [
    new RegExp(
      String.raw`\b(?:the\s+)?(?:typecheck(?:ing)?|type-check(?:ing)?|type check(?:ing)?|types|tsc|mypy|pyright)\s+${NOW}${CLEAN}\b`,
      "i",
    ),
    /\bno type errors\b/i,
  ],
  lint: [
    new RegExp(
      String.raw`\b(?:the\s+)?(?:lint(?:ing|er)?|eslint|ruff|clippy|flake8|prettier|format(?:ting)? check)\s+${NOW}(?:${CLEAN}|shows no (?:errors|problems|warnings))\b`,
      "i",
    ),
    /\bno lint (?:errors|warnings|problems)\b/i,
    /\blint-clean\b/i,
  ],
};

/**
 * Words that may come right before "tests" or "build" in a claim about the project's own checks.
 * Any other word names a specific check ("the offline test passes", "the Storybook build
 * succeeds"), often a script of the agent's own, which these checks can't match to a command.
 */
const GENERAL_QUALIFIER = new Set([
  "all",
  "the",
  "these",
  "those",
  "both",
  "my",
  "your",
  "our",
  "its",
  "and",
  "existing",
  "new",
  "remaining",
  "unit",
  "integration",
  "e2e",
  "end-to-end",
  "full",
  "entire",
  "whole",
  "python",
  "go",
  "rust",
  "frontend",
  "front-end",
  "backend",
  "back-end",
  "app",
  "project",
  "production",
  "prod",
  "release",
  "web",
  "api",
  "server",
  "client",
]);
const NAMED_SUBJECT: Partial<Record<CheckFamily, RegExp>> = {
  test: /([\w-]+)\s+(?:tests?|specs?|test suites?)\s+(?:now\s+|all\s+|still\s+|also\s+|both\s+|fully\s+)?(?:pass|are passing|is passing|are green|is green|succeed|ran clean|run clean)/i,
  build:
    /([\w-]+)\s+builds?\s+(?:now\s+|all\s+|still\s+|also\s+|both\s+|fully\s+)?(?:pass|succeed|is green|is clean|complete|works)/i,
};

/** "Type-check, lint and the production build pass": one verb for a list of checks. */
const LIST_CLAIM =
  /((?:[\w-]+[ \t]*,?[ \t]+){1,12}?[\w-]+)\s+(?:now\s+|all\s+|both\s+|still\s+)?(?:pass(?:ed)?|are (?:clean|green|passing)|succeed(?:ed)?)\b/i;
const LIST_ITEM: Record<CheckFamily, RegExp> = {
  test: /^(?:(?:the|all|unit|integration|e2e)\s+)*(?:tests?|specs?|test suite)$/i,
  build: /^(?:(?:the|production|prod|app|frontend|front-end|backend|full)\s+)*build$/i,
  typecheck: /^(?:the\s+)?(?:type-?check(?:ing)?|type check(?:ing)?|types|tsc|mypy|pyright)$/i,
  lint: /^(?:the\s+)?(?:lint(?:ing|er)?|eslint|ruff|clippy|prettier|format check)$/i,
};

/** The checks in a list just before the verb: the longest run of items that are all checks. */
function listedFamilies(s: string): CheckFamily[] {
  const m = LIST_CLAIM.exec(s);
  if (!m) return [];
  const items = m[1]!
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
    .map((x) => x.trim())
    .filter(Boolean);
  const out: CheckFamily[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const f = CHECK_FAMILIES.find((fam) => LIST_ITEM[fam].test(items[i]!));
    if (!f) break;
    out.push(f);
  }
  return out.length >= 2 ? [...new Set(out)] : [];
}

function namedCheck(s: string, family: CheckFamily): boolean {
  const word = NAMED_SUBJECT[family]?.exec(s)?.[1]?.toLowerCase();
  return !!word && !GENERAL_QUALIFIER.has(word) && !/^[\d,/]+$/.test(word);
}

/** Quoted text is someone else's words, or a plan quoting what an agent might say. */
const QUOTED = /"[^"\n]{3,}"|“[^”\n]{3,}”|`[^`\n]{2,}`|'[^'\n]{8,}'/g;
/** Hedged, conditional or still to happen: "should pass", "make sure the tests pass". */
const HEDGE =
  /\b(?:should|would|might|may|must|need(?:s)? to|make sure|ensure|expect(?:ed|s)?|hopefully|probably|likely|assuming|if|once|until|unless|whether|so that|to (?:verify|confirm|check|see|make))\b/i;
/** About another time or another runner: before the change, on main, in CI. */
const ELSEWHERE =
  /\b(?:before (?:my|the|this|these|your|any) (?:change|edit|fix|commit)s?|on main|on master|previously|used to|was passing|were passing|in ci|on ci|ci\b|locally for you|on your machine)/i;

/**
 * Sentences in an agent's message that say tests, the build, typecheck or lint passed. Skips
 * quoted text, code spans, negations ("couldn't run the tests"), hedges ("should pass"),
 * questions, and claims about another time or place ("passed before my change", "green in CI").
 */
export function checkClaims(text: string): CheckClaim[] {
  const out: CheckClaim[] = [];
  const unfenced = text.replace(/```[\s\S]*?```/g, " ");
  for (const sentence of sentences(unfenced)) {
    if (sentence.endsWith("?")) continue;
    if (/^\s*(?:>|\$|#!)/.test(sentence)) continue; // a blockquote or a shell line
    // "12 passed, 0 failed" is a pass, not a negation.
    const s = sentence
      .replace(QUOTED, " ")
      .replace(/\b(?:0|no|zero) (?:failed|failures|errors?)\b/gi, " ");
    if (NEGATION.test(s) || FUTURE_OR_QUESTION.test(s) || HEDGE.test(s) || ELSEWHERE.test(s))
      continue;
    const listed = listedFamilies(s);
    for (const family of CHECK_FAMILIES)
      if (
        listed.includes(family) ||
        (CLAIMS[family].some((re) => re.test(s)) && !namedCheck(s, family))
      )
        out.push({ family, sentence });
  }
  return out;
}
