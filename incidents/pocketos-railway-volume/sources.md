# Sources: PocketOS production volume deletion

> Reconstructed from public reports, not the original logs.

All sources were read in full on 2026-11-13. Quotes in the trace and the brief are copied from
them verbatim.

## Primary

- Jer Crane (founder, PocketOS), **"An AI Agent Just Destroyed Our Production Data. It Confessed
  in Writing."**, X article, 2026-04-25. https://x.com/lifeof_jer/status/2048103471019434248
  The source for the task context, the token, the published curl command, "It took 9 seconds",
  "No confirmation step", and the agent's written explanation (quoted "verbatim").
- Jer Crane, follow-up post on X, 2026-04-26. https://x.com/lifeof_jer/status/2048239829914423543

## Vendor

- Railway, **"Your AI wants to nuke your database. Guardrails fix that."**, Railway blog,
  2026-04-29. https://blog.railway.com/p/your-ai-wants-to-nuke-your-database
  Reproduces the same command; describes the token as "account scoped" and the call as going to a
  legacy endpoint "with no way to undo it"; says the data was recovered.

## Coverage

- The Register, **"Cursor-Opus agent snuffs out startup’s production database"**, 2026-04-27.
  https://www.theregister.com/2026/04/27/cursoropus_agent_snuffs_out_pocketos/
- Decrypt, **"AI Agent Deletes Startup’s Database in 9 Seconds, Founder Says"**, 2026-04-28.
  https://decrypt.co/365897/ai-agent-deletes-startup-database-9-seconds-founder-says
