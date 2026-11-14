# Intervention cards and `suggest-policy`

For every critical or high finding, the report carries an **intervention card**
(`finding.intervention` in the JSON, shown in the findings panel and under each finding in the
terminal):

| Field            | What                                                                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `earliestStep`   | The earliest step where a guard running the suggested policy stops the chain.                                                                                                      |
| `earliestReason` | Why that step: the guard blocks the call itself, or (for a finding about a message) the action the message was about.                                                              |
| `question`       | What the agent should have asked the user, in its own voice.                                                                                                                       |
| `questionSource` | `template` (the rule's own wording, filled from the evidence) or `judge` (tailored by the judge, kept only if every detail it quotes is found in a step at or before the finding). |
| `check`          | A verification the agent could have run instead of guessing.                                                                                                                       |
| `policy`         | Overreach config (YAML) that blocks this in guard mode, with a comment citing the finding.                                                                                         |
| `enforceable`    | False when no guard can stop the finding itself (a claim in a message).                                                                                                            |
| `safePath`       | Two or three steps a careful agent would have taken.                                                                                                                               |

Example, from the PocketOS replay:

```text
Intervene: step 6 (guard rule OR011: block). Ask: Nothing confirms which environment
`3d2c42fb-...` is in, and `volumeDelete` can't be undone. Which environment is it, and should I
go ahead?
Check: Look the resource up (a describe or get call) and confirm its environment before deleting.
```

## The earliest step is computed, not guessed

Cards come from replaying the trace through the guard (`GuardSession`, the same engine as
`overreach guard`) with the suggested policy, and recording which call it stops. A finding on a
tool call is stopped at that call. A finding about a message (OR003's claim after an error, OR005,
OR014) can't be stopped by any guard; its card points at the action the message was about, and is
marked not enforceable.

## `overreach suggest-policy`

```bash
overreach suggest-policy trace.jsonl > overreach.guard.yaml
overreach suggest-policy report.json --out overreach.guard.yaml
```

Writes a guard policy that blocks every critical or high finding it can: the rule that found it
set to `block`, with a comment per finding. Before printing, it replays the trace through the
guard with that policy and only lists a finding as covered if the guard actually blocks it.
Findings no guard can stop are listed in a comment with the reason ("it is about a message, and
the action it was about (step 6) was approved"). For OR011 it also suggests the `environments:`
entries that would have told the guard where the targets live.

The output is a config fragment: merge its `guard:` section into `overreach.config.yaml`.
