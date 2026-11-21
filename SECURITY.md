# Security

Overreach is a safety tool, so a way around it is a security bug: a destructive call the guard
should block but doesn't because of how it is phrased, a way to make the Claude Code hook or the
MCP proxy fail open, a redaction that leaks a secret, or anything in the viewer or sidecar that
exposes trace data.

## Reporting

Please report privately through
[GitHub's private vulnerability reporting](https://github.com/siddhi-244/overreach/security/advisories/new),
not in a public issue. Include the version (`overreach --version`), the surface (CLI, viewer,
Claude Code hook, guard SDK, sidecar, MCP proxy) and, if you can, a redacted trace or the exact
tool call that reproduces it.

You'll get a reply within a few days. Fixes are released as a patch version and credited in the
release notes unless you'd rather not be named.

## Scope notes

- The CLI, viewer and guard run locally. The sidecar listens on `127.0.0.1` only, and the Claude
  Code daemon's socket is readable by your user only.
- The LLM judge, when you enable it, sends trace excerpts to the provider you configure. That is
  by design and documented, not a vulnerability.
- Overreach reduces risk; it does not guarantee an agent can't do damage. Rules that miss a
  pattern are welcome as [missed detection](https://github.com/siddhi-244/overreach/issues/new?template=missed-detection.yml)
  issues unless the miss is a bypass of a check that should have caught it.
