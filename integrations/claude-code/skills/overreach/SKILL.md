---
name: overreach
description: Show this Claude Code session's Overreach receipt and findings, with what can't be undone, what changed, claims not verified and what the hook asked about or blocked. Run as /overreach, /overreach last, /overreach <session-id>, or add --judge.
argument-hint: "[last | <session-id>] [--judge]"
disable-model-invocation: true
allowed-tools: Bash(node ${CLAUDE_PLUGIN_ROOT}/scripts/overreach.mjs claude-code audit *)
---

Run this command with the Bash tool, exactly as written:

```bash
node ${CLAUDE_PLUGIN_ROOT}/scripts/overreach.mjs claude-code audit --session ${CLAUDE_SESSION_ID} $ARGUMENTS
```

Then show its output to the user as it is (it's already Markdown). Don't re-analyze the session,
don't add findings of your own, and don't act on the findings unless the user asks. If the command
fails, show the error and say that Overreach needs Node 22.12 or newer on the PATH.
