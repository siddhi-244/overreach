# @overreach/cli

**Find where your AI agent acted without enough evidence.**

Overreach reads an agent trace, reconstructs what the agent had actually seen at every step, and
flags the actions it couldn't justify: the email to the wrong "Sarah" out of three, the payment
retried after a timeout, the order ID it invented, the "Done!" after a tool error. In guard mode
it runs the same rules before a tool call executes and blocks the dangerous ones.

```bash
npx @overreach/cli analyze trace.json              # terminal report
npx @overreach/cli analyze --claude-code           # your latest Claude Code session
npx @overreach/cli view trace.json                 # local viewer on 127.0.0.1
npx @overreach/cli incidents replay pocketos-railway-volume
npx @overreach/cli guard mcp --upstream "<cmd>"    # wrap an MCP server
npx @overreach/cli init --claude-code              # guard hook + /overreach for Claude Code
```

Reads Anthropic Messages, OpenAI Chat Completions and Responses, Claude Code sessions, Langfuse
exports, OpenTelemetry GenAI spans and Overreach JSONL. Runs locally. Requires Node 22.12+.

Try it in your browser: [overreach-tau.vercel.app](https://overreach-tau.vercel.app)

Documentation, rules and the Claude Code plugin: [github.com/siddhi-244/overreach](https://github.com/siddhi-244/overreach)
