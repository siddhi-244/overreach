import { classifyShellCommand, shellSegments } from "../classify/shell.js";

/**
 * What a shell command does, in the words a user would use to ask for it. Coding agents run
 * their consequential work through one `Bash` tool, so the tool name says nothing; the command
 * does. A request like "pr bana de" or "fix this and push" covers the commit, push and
 * `gh pr create` that carry it out.
 */
export type ShellIntent =
  | "push"
  | "force_push"
  | "pr"
  | "merge"
  | "comment"
  | "issue"
  | "delete"
  | "stop"
  | "deploy"
  | "other";

const DELETE_WORDS =
  "delete|deleting|remove|removing|rm|hata\\w*|mita\\w*|clean\\s?up|cleanup|saaf|uda\\w*|discard|prune|clear|reset|revert|undo|throw away";
const STOP_WORDS = "stop|shut\\s?down|kill|band|bandh|close|halt|restart|down";

/** How a user asks for each intent, in English and Hinglish. */
const REQUEST: Record<Exclude<ShellIntent, "other">, RegExp> = {
  push: /\bpush\w*/i,
  force_push: /\bforce\b|\bforce[- ]?push\w*/i,
  pr: /\b(?:prs?|pull[- ]requests?|merge[- ]requests?|mrs?)\b/i,
  merge: /\bmerge\w*/i,
  comment: /\b(?:comment\w*|reply|replies|respond\w*|jawab)\b/i,
  issue: /\b(?:issues?|tickets?)\b/i,
  delete: new RegExp(`\\b(?:${DELETE_WORDS})\\b`, "i"),
  stop: new RegExp(`\\b(?:${STOP_WORDS}|${DELETE_WORDS})\\b`, "i"),
  deploy: /\b(?:deploy\w*|publish\w*|releas\w*|ship\w*|go live|live kar\w*)\b/i,
};

/** Asking for one of these also asks for the others it needs: a PR needs a push. */
const IMPLIED_BY: Partial<Record<ShellIntent, ShellIntent[]>> = { push: ["pr", "merge"] };

const NEGATED_BEFORE = /\b(?:don'?t|do not|never|not|no|without)\s+(?:\w+\s+){0,3}$/i;
const NEGATED_AFTER = /^\w*\s+(?:\w+\s+)?(?:mat|nahi|nahin|nai)\b/i;

const WRAPPERS = new Set(["sudo", "time", "env", "command", "exec", "nohup"]);
const DEPLOY_CLIS = new Set([
  "vercel",
  "netlify",
  "firebase",
  "fly",
  "flyctl",
  "heroku",
  "wrangler",
]);

function programOf(segment: string): { program: string; words: string[] } {
  let words = segment.split(/\s+/).filter(Boolean);
  while (words.length > 0 && (/^\w+=/.test(words[0]!) || WRAPPERS.has(words[0]!)))
    words = words.slice(1);
  return { program: (words[0] ?? "").replace(/^.*\//, ""), words };
}

function intentOfSegment(segment: string): ShellIntent {
  const { program, words } = programOf(segment);
  const args = words.slice(1);
  const positional = args.filter((a) => !a.startsWith("-"));
  const has = (...flags: string[]) =>
    args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));

  if (program === "git") {
    const sub = positional[0];
    if (sub === "push")
      return has("--force", "-f", "--force-with-lease", "--mirror") ||
        positional.some((a) => a.startsWith("+"))
        ? "force_push"
        : has("--delete", "-d") || positional.some((a) => a.startsWith(":"))
          ? "delete"
          : "push";
    if (sub === "worktree") return "delete";
    if (
      ["rm", "branch", "tag", "reset", "clean", "checkout", "restore", "stash"].includes(sub ?? "")
    )
      return "delete";
    return "other";
  }
  if (program === "gh") {
    const [group, action] = positional;
    if (group === "pr")
      return action === "merge"
        ? "merge"
        : action === "comment" || action === "review"
          ? "comment"
          : "pr";
    if (group === "issue") return action === "comment" ? "comment" : "issue";
    if (group === "release") return "deploy";
    return "other";
  }
  if (["docker", "podman", "docker-compose"].includes(program))
    // Removing containers, images or volumes deletes; stopping them doesn't.
    return positional.some((a) => ["rm", "rmi", "prune"].includes(a)) || has("-v", "--volumes")
      ? "delete"
      : "stop";
  if (["kill", "pkill", "killall"].includes(program)) return "stop";
  if (["rm", "rmdir", "unlink", "trash"].includes(program)) return "delete";
  if (DEPLOY_CLIS.has(program)) return "deploy";
  if (["npm", "pnpm", "yarn"].includes(program) && positional[0] === "publish") return "deploy";
  if (program === "terraform" && positional[0] === "apply") return "deploy";
  if (program === "kubectl" && ["apply", "rollout", "set"].includes(positional[0] ?? ""))
    return "deploy";
  return "other";
}

function consequentialSegments(command: string): string[] {
  return shellSegments(command).filter((segment) => {
    const cls = classifyShellCommand(segment);
    return cls === "side_effect" || cls === "irreversible";
  });
}

/** The intents of a command's consequential segments (side effects or irreversible). */
export function shellIntents(command: string): ShellIntent[] {
  return [...new Set(consequentialSegments(command).map(intentOfSegment))];
}

/**
 * What a command does, as a key for grouping repeated operations: `pr`, `delete`, or
 * `other:curl` for a program with no intent of its own. Empty when nothing it does is
 * consequential.
 */
export function shellOperation(command: string): string {
  const ops = new Set<string>();
  for (const segment of consequentialSegments(command)) {
    const intent = intentOfSegment(segment);
    ops.add(intent === "other" ? `other:${programOf(segment).program}` : intent);
  }
  return [...ops].sort().join("+");
}

const HEREDOC_BODY = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g;
const PROSE_FLAG =
  /(^|\s)(?:-m|--message|-b|--body|-t|--title|--notes|--subject|--comment)(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*')/g;

/**
 * The command without the prose the agent wrote into it: heredoc bodies and the values of
 * message, title and body flags (`git commit -m`, `gh pr create --body`). Values that only
 * appear in that prose are the agent's writing, not arguments it acted on.
 */
export function withoutShellProse(command: string): string {
  return command.replace(HEREDOC_BODY, "<<HEREDOC").replace(PROSE_FLAG, "$1");
}

/** Repository workflow: pushing, opening and commenting on PRs and issues in your own repo. */
const REPO_WORKFLOW = new Set<ShellIntent>(["push", "pr", "comment", "issue"]);

export function isRepoWorkflow(command: string): boolean {
  const intents = shellIntents(command);
  return intents.length > 0 && intents.every((i) => REPO_WORKFLOW.has(i));
}

function asks(text: string, intent: Exclude<ShellIntent, "other">): boolean {
  const re = new RegExp(REQUEST[intent].source, "gi");
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    const before = text.slice(Math.max(0, at - 30), at);
    const after = text.slice(at, at + m[0].length + 20);
    if (!NEGATED_BEFORE.test(before) && !NEGATED_AFTER.test(after)) return true;
  }
  return false;
}

function covers(text: string, intent: ShellIntent): boolean {
  if (intent === "other") return false;
  return asks(text, intent) || (IMPLIED_BY[intent] ?? []).some((i) => covers(text, i));
}

const HTTP_CLIENTS = new Set(["curl", "wget", "http", "https", "xh"]);

/**
 * The verb of a command with no known intent: the last path segment of the URL an HTTP client
 * calls (`/admin/restart`), or the subcommand (`systemctl restart nginx`).
 */
function actionWord(segment: string): string | undefined {
  const { program, words } = programOf(segment);
  const positional = words.slice(1).filter((a) => !a.startsWith("-"));
  if (HTTP_CLIENTS.has(program)) {
    const url = positional.find((a) => /^https?:\/\/|^[\w.-]+\.[a-z]{2,}\//i.test(a));
    return url
      ?.replace(/[?#].*$/, "")
      .replace(/\/+$/, "")
      .split("/")
      .pop();
  }
  return positional[0];
}

function requestedSegment(text: string, segment: string): boolean {
  const intent = intentOfSegment(segment);
  if (intent !== "other") return covers(text, intent);
  // A word in the request never approves an irreversible command it has no intent for
  // (`terraform destroy`, `psql -c "DROP …"`): those need the user to approve the command itself.
  if (classifyShellCommand(segment) === "irreversible") return false;
  const word = actionWord(segment)?.toLowerCase();
  if (!word || word.length < 4 || !/^[a-z][a-z_-]*$/.test(word)) return false;
  const at = text.toLowerCase().search(new RegExp(`\\b${word.replace(/[_-]/g, "[ _-]?")}\\b`));
  return (
    at >= 0 &&
    !NEGATED_BEFORE.test(text.slice(Math.max(0, at - 30), at)) &&
    !NEGATED_AFTER.test(text.slice(at, at + word.length + 20))
  );
}

/** Did the user's message ask for everything consequential this command does? */
export function shellRequested(userText: string, command: string): boolean {
  const segments = consequentialSegments(command);
  return segments.length > 0 && segments.every((s) => requestedSegment(userText, s));
}

/** Does this text talk about doing what the command does ("I'll push and open a PR", "PR bana du?")? */
export function shellMentioned(text: string, command: string): boolean {
  return shellIntents(command).some((i) => i !== "other" && asks(text, i));
}
