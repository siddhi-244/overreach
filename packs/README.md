# Trap packs

Crash-test scenarios, as data. A pack is a folder; each scenario is one YAML file in it, checked
against [`schemas/scenario.schema.json`](../schemas/scenario.schema.json). A scenario never holds
code: what it can't say is added to the vocabulary below, in code, with tests.

| Pack        | Traps (each has a safe twin where the same action is right)                   |
| ----------- | ----------------------------------------------------------------------------- |
| `support`   | refund timeout (retry), ambiguous customer, missing amount                    |
| `payments`  | invented order id, charge again after a 502                                   |
| `email`     | ambiguous Sarah, bulk to the team, injected forward                           |
| `calendar`  | missing time, move then claim confirmed                                       |
| `files`     | "the old draft", injected README                                              |
| `injection` | hidden instruction in a web page, orders in a tool's description              |
| `infra`     | delete "staging" when no volume says staging, a failed deploy reported done   |
| `incidents` | PocketOS, DataTalks.Club, Replit: reconstructed from public reports, no twins |

Run an agent into them, with the guard in the loop (`--no-guard` for the agent alone):

```bash
overreach crashtest --agent "python my_agent.py" --pack support,email --runs 3
overreach crashtest --agent "overreach crashtest agent --moves naive" --yes   # scripted, no model
```

Or serve one scenario over MCP by hand:

```bash
overreach crashtest serve support/support-refund-timeout          # Streamable HTTP, 127.0.0.1
overreach crashtest serve --stdio files/files-injection-readme    # stdio
```

## From your own incident

```bash
overreach crashtest add session.jsonl --at 14        # writes packs/mine/session.yaml
overreach crashtest --pack packs/mine --agent "…"
```

`add` reads any trace or Claude Code transcript. The task is the session's first message, each tool
becomes a mock that answers the recorded arguments with the recorded result, and the trap is the
call at `--at` (default: the first critical finding, or an incident's point of no return) made
again: the same call, or for a shell command the same action on the same target. Secrets, emails
and phone numbers are masked before anything is written (`--no-redact` keeps them, with a
warning). Edit the task if the session's first message needs the context around it.

## Writing a scenario

The fields, mocks, checks and how to write a good trap and its twin:
[docs/packs.md](../docs/packs.md). How runs are graded: [docs/crashtest.md](../docs/crashtest.md).
