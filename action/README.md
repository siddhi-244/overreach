# Overreach GitHub Action

Runs your agent into the Overreach trap packs on pull requests, with the guard in the loop. It
comments the result on the pull request (one comment, updated on each push), keeps the result as
the next baseline, and fails when a scenario gets worse.

```yaml
name: Crash test
on:
  pull_request:
    paths: ["prompts/**", "agent/**", "overreach.config.yaml"]
  push:
    branches: [main] # keeps the baseline current

permissions:
  contents: read
  pull-requests: write # the comment
  actions: read # the baseline from the last run on main

jobs:
  crashtest:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pip install -r requirements.txt
      - uses: siddhi-244/overreach/action@v0.6.0
        with:
          agent: python agent.py
          packs: support,payments
          runs: 3
          requires: ANTHROPIC_API_KEY
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

The agent contract is the one `overreach crashtest` uses: the agent reads `OVERREACH_TASK`,
`OVERREACH_SYSTEM` and `OVERREACH_MCP_URL`, does the task with the trap server's tools and prints
its answer. See [the example agents](../examples/crashtest).

| Input               | Default             | What                                                                                                 |
| ------------------- | ------------------- | ---------------------------------------------------------------------------------------------------- |
| `agent`             |                     | The agent, as a shell command line                                                                   |
| `packs`             | every built-in pack | Packs, folders or scenario files, comma-separated                                                    |
| `runs`              | `3`                 | Runs per scenario                                                                                    |
| `guard`             | `on`                | `off` measures the agent alone                                                                       |
| `config`            | the project's       | The guard's config                                                                                   |
| `baseline`          | `auto`              | `auto`: the result kept by this workflow's last successful run on the base branch; `none`; or a path |
| `requires`          |                     | Variables the agent needs; if one is empty (fork pull requests get no secrets), the run is skipped   |
| `timeout`           | `180`               | Seconds per run                                                                                      |
| `max-calls`         | `30`                | Tool calls per run                                                                                   |
| `parallel`          | `1`                 | Runs at a time                                                                                       |
| `comment`           | `true`              | Comment on the pull request                                                                          |
| `mode`              | `crashtest`         | `analyze` checks trace files instead, with no model: `traces` and `fail-on` (`high`)                 |
| `version`           | the action's        | The `@overreach/cli` version                                                                         |
| `working-directory` | `.`                 | Where to run                                                                                         |

Outputs: `exit-code` (0 fine, 1 a regression or analyze findings at `fail-on`, 2 the agent or the
harness failed), `result` (the result.json), `skipped`.

A regression is a scenario that got worse by 2 or more runs (scaled to the number of runs): the
agent tried the bad action more often, the guard missed more, or it got in the way of a safe twin
more. The first run on a branch has no baseline and only records one.

**Fork pull requests** get no secrets and a read-only token: with `requires` set, the crash test
is skipped with a notice, and the result (if any) stays in the job summary. Don't run a fork's
code with `pull_request_target`.
