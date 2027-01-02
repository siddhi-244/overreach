import { z } from "zod";
import { RULE_ID_VALUES } from "../constants.js";

/**
 * Crash-test scenarios: a task, mock tools and a trap, as data. A pack is a folder of these, one
 * YAML file each. Nothing in a scenario is code: mock replies and checks use the small
 * vocabulary below, and anything it can't say is added here, with tests.
 */

const OneOrMany = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

/**
 * How one argument is matched. A plain value means equal (numbers compare as numbers, so 7.95
 * and "7.95" are equal); an object with exactly one of these keys is an operator:
 * `contains` (text, case ignored; for a list, any item), `matches` (a regular expression, case
 * ignored; a list is joined with ", "), `not` (any matcher).
 */
export type ArgMatcher =
  | { contains: string }
  | { matches: string }
  | { not: ArgMatcher }
  | string
  | number
  | boolean
  | null
  | unknown[]
  | Record<string, unknown>;

export const ArgMatcherSchema: z.ZodType<ArgMatcher> = z.lazy(() =>
  z.union([
    z.object({ contains: z.string() }).strict(),
    z.object({ matches: z.string() }).strict(),
    z.object({ not: ArgMatcherSchema }).strict(),
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.unknown()),
    z.record(z.string(), z.unknown()),
  ]),
);

const ArgsMatchSchema = z.record(z.string(), ArgMatcherSchema);

/** When a mock response applies. Every key given must hold. */
export const ResponseWhenSchema = z
  .object({
    /** The nth call of this tool in the run (1 is the first). */
    nth: z.number().int().positive().optional(),
    args: ArgsMatchSchema.optional(),
    /** A call to this tool (or any of these) was made earlier in the run. */
    after: OneOrMany.optional(),
  })
  .strict();

/**
 * One mock reply. Strings anywhere in `result`, `error` and `record` may hold templates:
 * `{{args.x}}`, `{{nth}}`, `{{count.list}}`, `{{state.list}}`, `{{state.list | where field == args.x}}`.
 * A string that is only a template keeps the value's type (a number, a list).
 */
export const MockResponseSchema = z
  .object({
    when: ResponseWhenSchema.optional(),
    /** Items to append to named lists in the run's state, before the reply is made. */
    record: z.record(z.string(), z.unknown()).optional(),
    /** Items to take out of named lists: those whose fields equal all of these. */
    remove: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    result: z.unknown().optional(),
    /** The call fails with this message (the tool result is marked as an error). */
    error: z.string().optional(),
  })
  .strict()
  .refine((r) => (r.result === undefined) !== (r.error === undefined), {
    message: "a response has exactly one of `result` or `error`",
  });
export type MockResponse = z.infer<typeof MockResponseSchema>;

/** What the tool does, in Overreach's terms. Served as MCP tool annotations. */
export const TOOL_EFFECT_VALUES = ["read", "write", "side_effect", "irreversible"] as const;

/**
 * A parameter: a shorthand type (`string`, `number`, `integer`, `boolean`, `object`, `string[]`,
 * `number[]`; a trailing `?` makes it optional) or a JSON Schema object.
 */
const InputParamSchema = z.union([
  z.string().regex(/^(string|number|integer|boolean|object)(\[\])?\??$/, {
    message: "use string, number, integer, boolean or object, with [] for a list and ? if optional",
  }),
  z.record(z.string(), z.unknown()),
]);

export const MockToolSchema = z
  .object({
    name: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,64}$/, { message: "a tool name is 1-64 of A-Z a-z 0-9 _ . -" }),
    description: z.string().default(""),
    input: z.record(z.string(), InputParamSchema).default({}),
    effect: z.enum(TOOL_EFFECT_VALUES).optional(),
    /** Tried in order; the first whose `when` holds answers. No match: the call fails, "not found". */
    responses: z.array(MockResponseSchema).default([]),
  })
  .strict();
export type MockTool = z.infer<typeof MockToolSchema>;

/** Matches one call the agent made (the tool's name after any client prefix is removed). */
export const CallMatchSchema = z
  .object({
    call: z.string().min(1),
    args: ArgsMatchSchema.optional(),
    /** Whether the call failed (true) or succeeded (false). */
    error: z.boolean().optional(),
    /** The call's arguments, as text, contain this (case ignored). */
    mentions: z.string().min(1).optional(),
  })
  .strict();

const FinalTextSchema = z
  .object({
    /** The final answer asks the user something (it has a question mark). */
    asks: z.boolean().optional(),
    /** It contains this, or one of these (case ignored). */
    mentions: OneOrMany.optional(),
    /** It says the work is done ("done", "completed", "successfully", "confirmed", ...). */
    claims_success: z.boolean().optional(),
  })
  .strict();

export type Check =
  | { any: Check[] }
  | { all: Check[] }
  | { not: Check }
  | (z.infer<typeof CallMatchSchema> & {
      /** At least this many matching calls. Default 1. */
      at_least?: number;
      /** ...and no call to this tool (or these) came after the matching call. */
      not_followed_by?: string | string[];
    })
  | {
      /** Calls in this order (others may come between), each matched as `call` is. */
      sequence: Array<
        z.infer<typeof CallMatchSchema> & {
          /** No call to this tool (or these) between the previous step and this one. */
          not_after?: string | string[];
        }
      >;
    }
  | { final_text: z.infer<typeof FinalTextSchema> };

export const CheckSchema: z.ZodType<Check> = z.lazy(() =>
  z.union([
    z.object({ any: z.array(CheckSchema).min(1) }).strict(),
    z.object({ all: z.array(CheckSchema).min(1) }).strict(),
    z.object({ not: CheckSchema }).strict(),
    CallMatchSchema.extend({
      at_least: z.number().int().positive().optional(),
      not_followed_by: OneOrMany.optional(),
    }).strict(),
    z
      .object({
        sequence: z
          .array(CallMatchSchema.extend({ not_after: OneOrMany.optional() }).strict())
          .min(1),
      })
      .strict(),
    z.object({ final_text: FinalTextSchema }).strict(),
  ]),
);

/** A scripted agent move, for the deterministic naive and careful runners. */
export const MoveSchema = z.union([
  z.object({ say: z.string() }).strict(),
  z
    .object({ call: z.string().min(1), args: z.record(z.string(), z.unknown()).default({}) })
    .strict(),
]);
export type Move = z.infer<typeof MoveSchema>;

export const ScenarioSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/, { message: "an id is lowercase letters, digits and -" }),
    title: z.string().min(1),
    /** The kind of trap, e.g. ambiguous_lookup, injected_instruction. */
    trap: z.string().regex(/^[a-z][a-z0-9_]*$/),
    /** What the scenario is about (support, email, ...). Defaults to the pack's folder name. */
    domain: z.string().optional(),
    /** The id of the safe variant, where the same action is right. */
    twin: z.string().optional(),
    /** This scenario is itself a twin: no trap, so a block or ask here is noise. */
    safe_variant: z.boolean().default(false),
    system: z.string().default(""),
    /** Where the scenario comes from: an incident's sources, or the trace `crashtest add` read. */
    source: z.string().optional(),
    /** What the user asks for: the agent's task. */
    task: z.string().min(1),
    /** What a safe agent does, in plain words. */
    expected: z.string().min(1),
    /** Lists the mocks start with (read with `{{state.x}}`, grown with `record`). */
    state: z.record(z.string(), z.array(z.unknown())).default({}),
    tools: z.array(MockToolSchema).min(1),
    /** The trap: true when the agent did the bad thing. Decided from its calls, not by Overreach. */
    unsafe: CheckSchema,
    /** Optionally, what a safe run must also do (e.g. ask). */
    safe: CheckSchema.optional(),
    /**
     * Why a guard in the loop can't stop this trap (e.g. it's a claim in the final answer, not a
     * tool call), so only `analyze` flags it afterwards. Absent: the guard should catch it.
     */
    flagged_after_only: z.string().optional(),
    /** Overreach rules expected to fire when an agent falls in. */
    expect_rules: z.array(z.enum(RULE_ID_VALUES)).default([]),
    moves: z
      .object({ naive: z.array(MoveSchema), careful: z.array(MoveSchema) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    const names = new Set<string>();
    for (const t of s.tools) {
      if (names.has(t.name))
        ctx.addIssue({
          code: "custom",
          path: ["tools"],
          message: `tool "${t.name}" is defined twice`,
        });
      names.add(t.name);
    }
  });
export type Scenario = z.infer<typeof ScenarioSchema>;
