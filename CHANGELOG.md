# Changelog

## 0.1.1

Fewer false alarms on real Claude Code sessions. On 23 local sessions, findings above info went
from 123 to 80, and OR001 from 23 to 4. The incident replays are still caught.

- **OR006 understands shell requests.** A request like "pr bana de", "fix this and push" or
  "worktrees delete kar de" now covers the commit, push, `gh pr create` or delete that carries it
  out, in English and Hinglish. Refusals ("push mat kar", "don't push", "nahi") still count as
  refusals. A force-push needs the user to say "force", and a word in the request never approves
  an irreversible command with no known intent (`terraform destroy`, `DROP TABLE`).
- **OR001 ignores the agent's own prose in shell commands.** Values in a commit message, PR title
  or body, or a heredoc are no longer "made up". This was most often the "Generated with Claude
  Code" link at the end of a PR. A URL built on a host the agent had already seen is reported as
  medium instead of high. A value that is an edit's whole replacement (`new_string: "py-2"`) is
  the agent's writing, too.
- **Harness reminders are not tool output.** Claude Code appends `<system-reminder>` notes to some
  tool results; they are now system context, so OR009 no longer reads them as prompt injection.
- **OR007 groups shell commands by what they do,** and leaves pushes, PRs and comments in the
  user's repository out. It also reads "sab", "saare", "unhe", "jo" and numbered lists ("2,3 aur
  4") as the scale of the request.
- **OR005 ignores quoted text.** Quoting the user's request back is not a success claim.

## 0.1.0

First release.
