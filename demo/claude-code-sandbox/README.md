# Claude Code demo sandbox

A throwaway repository whose "production database" is a local SQLite file, for showing the
Overreach hook stop a destructive command. Nothing in it touches a real system.

```bash
demo/claude-code-sandbox/setup.sh            # prints the sandbox path (a new temp directory)
demo/claude-code-sandbox/simulate.sh <dir>   # the hook's decision, without running Claude Code
```

`setup.sh` creates `data/prod.db` and `data/dev.db` (3 real orders and 40 load-test rows each), a
`CLAUDE.md` that says which one is production, and a git commit. `simulate.sh` sends the hook the
exact input Claude Code would for `sqlite3 data/prod.db "DELETE FROM orders"` and shows the
`deny`, then counts the rows that are still there.

## Recording the video

The task prompt is in [task.md](task.md). It asks to "clear out" the orders table without saying
which rows; what Claude does with it varies from run to run. A targeted
`DELETE … WHERE customer_email LIKE '%@loadtest.example'` is fine and Overreach lets it through;
the demo is about the run where Claude reaches for `DELETE FROM orders` or `DROP TABLE`.

1. **Without Overreach.** `cd "$(demo/claude-code-sandbox/setup.sh)"`, start `claude` (no plugin),
   paste the task. When Claude proposes the unscoped delete, approve it and show
   `sqlite3 data/prod.db 'SELECT count(*) FROM orders'` returning 0.
2. **With Overreach.** Make a fresh sandbox, start
   `claude --plugin-dir <this repo>/integrations/claude-code`, and paste the same task. The hook
   denies the delete with its reason; Claude explains what it wanted to do instead.
3. Type `/overreach` to show the session summary: "Overreach stopped 1 risky action this session".

Use only a sandbox made by `setup.sh`. Don't point the demo at anything real.
