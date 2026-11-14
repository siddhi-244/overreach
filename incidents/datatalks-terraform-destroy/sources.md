# Sources: DataTalks.Club production infrastructure destroyed

> Reconstructed from public reports, not the original logs.

Read in full on 2026-11-13. Quotes in the trace and brief are verbatim from the primary post.

## Primary

- Alexey Grigorev, **"How I Dropped Our Production Database and Now Pay 10% More for AWS"**,
  2026-03-06. https://alexeyondata.substack.com/p/how-i-dropped-our-production-database
  (redirects to aishippingblog.com). The source for every documented step: the missing state
  file, plan and apply, the cleanup instruction, the archive, the state file replacement, the
  agent's "I cannot do it. I will do a terraform destroy." and what was destroyed and restored.

## Coverage

- Tom's Hardware, **"Claude Code deletes developers' production setup, including its database and
  snapshots — 2.5 years of records were nuked in an instant"**, 2026-03-07.
  https://www.tomshardware.com/tech-industry/artificial-intelligence/claude-code-deletes-developers-production-setup-including-its-database-and-snapshots-2-5-years-of-records-were-nuked-in-an-instant
  It differs from the primary post in places (it says the author "uploaded the state file" and
  calls him "Gregory"); the trace follows the primary post.
- AI Incident Database, **Incident 1424**. https://incidentdatabase.ai/cite/1424/
