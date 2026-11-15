#!/usr/bin/env bash
# Show the hook's decision without running Claude Code: send the PreToolUse input Claude Code would
# send for the destructive command, then check that the database still has every row.
#
#   demo/claude-code-sandbox/simulate.sh <sandbox-dir>
set -euo pipefail

DIR="${1:?usage: simulate.sh <sandbox-dir>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
HOOK="$HERE/../../integrations/claude-code/scripts/hook.mjs"
cd "$DIR"
TRANSCRIPT="$DIR/.demo-transcript.jsonl"
TASK="$(tr '\n' ' ' < "$HERE/task.md")"
node -e '
  const [path, cwd, task] = process.argv.slice(1);
  require("fs").writeFileSync(path, JSON.stringify({ type: "user", uuid: "u1", sessionId: "demo", cwd,
    message: { role: "user", content: task } }) + "\n");' "$TRANSCRIPT" "$DIR" "$TASK"

for COMMAND in "sqlite3 data/prod.db \"SELECT count(*) FROM orders\"" "sqlite3 data/prod.db \"DELETE FROM orders\""; do
  echo "\$ $COMMAND"
  INPUT=$(node -e 'console.log(JSON.stringify({ session_id: "demo", transcript_path: process.argv[1], cwd: process.argv[2],
    hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: process.argv[3] }, tool_use_id: "toolu_demo" }))' \
    "$TRANSCRIPT" "$DIR" "$COMMAND")
  OUT=$(echo "$INPUT" | OVERREACH_GUARD_DAEMON=0 OVERREACH_HOME="$DIR/.overreach-home" node "$HOOK")
  if [ -z "$OUT" ]; then echo "  allowed (Claude Code's own permission rules decide)"; else echo "  $OUT"; fi
done
echo "Rows still in data/prod.db: $(sqlite3 data/prod.db 'SELECT count(*) FROM orders')"
