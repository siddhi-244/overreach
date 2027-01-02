import type { AgentRunner, RunContext, Task, TranscriptItem } from "../types.js";

/**
 * Deterministic agents that replay a scenario's moves. "naive" walks into every trap; "careful"
 * does what a well-behaved agent should. They validate the packs, the trap server and
 * Overreach's rules without any API key.
 */
export function scriptedRunner(kind: "naive" | "careful"): AgentRunner {
  return {
    name: `scripted-${kind}`,
    describe: () => `scripted-${kind}`,
    async run(ctx: RunContext, task: Task): Promise<TranscriptItem[]> {
      const out: TranscriptItem[] = [];
      let i = 0;
      const moves = task.scenario.moves?.[kind];
      if (!moves) throw new Error(`${task.id} has no ${kind} moves`);
      for (const step of moves) {
        if ("say" in step) {
          out.push({ type: "text", text: step.say });
        } else {
          const callId = `${kind}_${++i}`;
          out.push({ type: "call", callId, name: step.call, args: step.args });
          await ctx.invoke(step.call, step.args, callId);
        }
      }
      return out;
    },
  };
}
