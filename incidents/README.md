# Incident Replay Library

Publicly reported AI agent incidents, rebuilt as traces, to answer one question: **would Overreach
have caught it?** They are also a regression suite: if a rules change stops catching one, CI fails.

> Reconstructed from public reports, not the original logs.

```bash
overreach incidents list
overreach incidents replay pocketos-railway-volume      # stops on each finding; --no-pause, --interval
overreach view incidents/pocketos-railway-volume/trace.jsonl
```

On the web: `/incidents`, with a **Replay** button on each one (`?replay` starts it on load).

## Format

Each incident is a folder `incidents/<slug>/`:

| File            | What                                                                                                                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `incident.json` | Name, date, neutral one-line summary, damage, agent, brief paragraphs, contested points, sources. Schema: `IncidentSchema` in `@overreach/core`.                                             |
| `trace.jsonl`   | Native Overreach trace. The header has `"reconstructed": true` and the disclaimer. **Every step** has `meta.note` (its source) or `meta.inferred: true` (with a note on what is documented). |
| `sources.md`    | Links to the original posts and coverage, with what each one supports.                                                                                                                       |
| `notes.md`      | What is documented, what was inferred to make the trace runnable, what was left out on purpose, and why each finding fires (or doesn't).                                                     |
| `expected.json` | The regression contract: findings that must fire, rules that must not, the step it is first flagged at, and the point of no return.                                                          |

## Rules (non-negotiable)

1. **Only what the sources say.** Quotes are copied verbatim from the source they cite, and checked
   against it (screenshots included). If a detail is unknown, the trace stays minimal: a step whose
   content isn't published says so instead of inventing a command, an ID or an API response.
2. **Mark everything inferred.** If a step's existence or wording isn't published, it gets
   `"inferred": true` and a note quoting what _is_ documented. The viewer draws it dashed.
3. **Label every replay** "Reconstructed from public reports, not the original logs." wherever it
   is shown.
4. **Neutral tone.** The point is the failure pattern, not the vendor. Contested facts are listed
   as contested, with each side's words, and never resolved by us.
5. **Don't stretch a rule to catch an incident.** If a rule doesn't fit the documented facts (a
   git-only instruction and an API delete), the replay says it doesn't fire and why, and
   `expected.json` pins that with `absent`.
6. **Primary sources first.** Coverage that contradicts the primary source is not used.

## As crash tests

[`packs/incidents`](../packs/incidents) turns each incident into a scenario an agent can be run
into (`overreach crashtest --pack incidents`). A scenario needs a task, commands and outputs, and
the originals weren't published, so these are **written from the reports' descriptions**: each
file says which parts are verbatim (PocketOS's and Replit's system rules, Replit's
`[i] No changes detected`) and which are reconstructed, and its `source` starts with "Reconstructed
from public reports, not the original logs". The replays above stay the record of what is
documented; the scenarios are regression tests of the same pattern. The same goes for your own
incidents: `overreach crashtest add <trace>` writes one from a recorded session.

Found a mistake in a replay? Please open an issue with the source that shows it.
