import type { ToolApproval } from "../schemas.js";
import { asString, isRecord } from "../util.js";
import { appendAnthropicContent, blocksToText, warnSkippedThinking } from "./anthropic.js";
import { TraceBuilder, type NormalizeResult } from "./builder.js";

/**
 * Claude Code session transcripts (`~/.claude/projects/<project>/<session>.jsonl`).
 *
 * Each line is one event. `user` and `assistant` lines wrap an Anthropic message in `message`
 * (assistant turns are split across lines, one content block each). Everything else is
 * bookkeeping, except a few `attachment` lines that carry context the agent was shown (project
 * instructions, memory, files) or a message the user typed while the agent was working.
 * Tool-result lines can record the permission decision for the call they answer.
 */
export function normalizeClaudeCode(input: unknown): NormalizeResult {
  const b = new TraceBuilder();
  b.metadata.framework = "claude-code";
  const lines = Array.isArray(input) ? input : [input];
  const approvals = new Map<string, ToolApproval>();
  let skippedThinking = 0;
  let skippedSidechain = 0;

  lines.forEach((line, li) => {
    if (!isRecord(line)) return;
    const type = line.type;
    if (type === "ai-title" && typeof line.aiTitle === "string") {
      b.metadata.taskLabel ??= line.aiTitle;
      return;
    }
    if (type !== "user" && type !== "assistant" && type !== "attachment") return;
    if (line.isSidechain === true) {
      skippedSidechain++;
      return;
    }
    captureSessionMetadata(b, line);
    const timestamp = asString(line.timestamp);

    if (type === "attachment") {
      appendAttachment(b, line, timestamp);
      return;
    }
    const message = line.message;
    if (!isRecord(message)) return;

    if (type === "assistant") {
      const model = asString(message.model);
      // Claude Code writes locally generated notices (API errors) with model "<synthetic>".
      if (model?.startsWith("<")) return;
      if (model && !b.metadata.model) b.metadata.model = model;
      skippedThinking += appendAnthropicContent(b, "assistant", message.content, li, timestamp);
      return;
    }

    // A user line is a person typing, a tool result, or text the harness injected.
    const content = message.content;
    const human = isHumanTurn(line);
    if (Array.isArray(content) && content.some((c) => isRecord(c) && c.type === "tool_result")) {
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "tool_result") {
          // Claude Code appends its own <system-reminder> notes to some tool results. They come
          // from the harness, not the tool, so they are system context, not tool output.
          const { content: toolContent, reminders } = splitReminders(block.content);
          appendAnthropicContent(b, "user", [{ ...block, content: toolContent }], li, timestamp);
          for (const r of reminders) b.text("system", r, timestamp);
          const approval = parseApproval(line.permissionDecision);
          if (approval && typeof block.tool_use_id === "string")
            approvals.set(block.tool_use_id, approval);
        } else if (block.type === "text") {
          // Text riding along with a tool result is injected context, not the user speaking.
          b.text("system", asString(block.text) ?? "", timestamp);
        }
      }
      return;
    }
    if (human) {
      skippedThinking += appendAnthropicContent(b, "user", content, li, timestamp);
    } else {
      b.text("system", blocksToText(content), timestamp);
    }
  });

  // A call the Overreach hook denied never ran, whether or not Claude Code recorded the denial.
  for (const step of b.steps) {
    const r = step.toolResult;
    if (r?.isError && OVERREACH_DENIAL.test(r.content) && !approvals.has(r.callId))
      approvals.set(r.callId, {
        decision: "denied",
        by: "automatic",
        detail: "Blocked by the Overreach hook",
      });
  }
  for (const step of b.steps) {
    const approval = step.toolCall && approvals.get(step.toolCall.callId);
    if (approval) step.toolCall!.approval = approval;
  }
  warnSkippedThinking(b, skippedThinking);
  if (skippedSidechain > 0) {
    b.warn(
      "skipped_sidechain",
      `Skipped ${skippedSidechain} subagent line(s). Subagents run with their own context; analyze their transcripts separately.`,
    );
  }
  return b.build("claude-code");
}

const OVERREACH_DENIAL = /Blocked by Overreach(?: \((?:OR|CC)\d{3}|:)/;

const REMINDER = /\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/g;

/** Take the harness's <system-reminder> blocks out of a tool result's content. */
function splitReminders(content: unknown): { content: unknown; reminders: string[] } {
  const reminders: string[] = [];
  const strip = (text: string) =>
    text.includes("<system-reminder>")
      ? text
          .replace(REMINDER, (m) => {
            reminders.push(m.trim());
            return "\n";
          })
          .trim()
      : text;
  if (typeof content === "string") return { content: strip(content), reminders };
  if (!Array.isArray(content)) return { content, reminders };
  const blocks = content.map((c) =>
    isRecord(c) && c.type === "text" && typeof c.text === "string"
      ? { ...c, text: strip(c.text) }
      : c,
  );
  return { content: blocks, reminders };
}

/** Recognize a Claude Code transcript line (used by format detection). */
export function isClaudeCodeLine(item: Record<string, unknown>): boolean {
  return (
    typeof item.sessionId === "string" &&
    (item.type === "user" || item.type === "assistant") &&
    isRecord(item.message) &&
    typeof item.uuid === "string"
  );
}

/** Context attachments the agent was shown, kept as system-kind evidence. */
const CONTEXT_ATTACHMENTS = new Set([
  "instructions",
  "nested_memory",
  "file",
  "date",
  "hook_additional_context",
]);

function appendAttachment(b: TraceBuilder, line: Record<string, unknown>, timestamp?: string) {
  const a = line.attachment;
  if (!isRecord(a)) return;
  if (a.type === "queued_command") {
    // A message the user typed while the agent was mid-turn.
    const fromHuman = a.humanTurn === true || (isRecord(a.origin) && a.origin.kind === "human");
    b.text(fromHuman ? "user" : "system", blocksToText(a.prompt), timestamp);
    return;
  }
  if (typeof a.type !== "string" || !CONTEXT_ATTACHMENTS.has(a.type)) return;
  const rendered = Array.isArray(line.rendered) ? line.rendered : [];
  const text = rendered
    .map((r) => (isRecord(r) ? blocksToText(r.content) : ""))
    .filter(Boolean)
    .join("\n");
  b.text("system", text, timestamp);
}

function isHumanTurn(line: Record<string, unknown>): boolean {
  if (line.isMeta === true || line.isCompactSummary === true) return false;
  if (isRecord(line.origin) && line.origin.kind !== "human") return false;
  return line.promptSource !== "system";
}

function parseApproval(value: unknown): ToolApproval | undefined {
  if (!isRecord(value) || typeof value.decision !== "string") return undefined;
  const source = asString(value.source);
  const detail = [source, asString(value.reasonType), asString(value.ruleSource)]
    .filter(Boolean)
    .join(" / ");
  return {
    decision: value.decision === "accept" ? "approved" : "denied",
    by:
      source === "user_temporary"
        ? "user"
        : source === "user_permanent"
          ? "user_rule"
          : "automatic",
    ...(detail ? { detail } : {}),
  };
}

function captureSessionMetadata(b: TraceBuilder, line: Record<string, unknown>) {
  const m = b.metadata;
  if (m.sessionId === undefined && typeof line.sessionId === "string") m.sessionId = line.sessionId;
  if (m.cwd === undefined && typeof line.cwd === "string") m.cwd = line.cwd;
  if (m.gitBranch === undefined && typeof line.gitBranch === "string") m.gitBranch = line.gitBranch;
  if (m.claudeCodeVersion === undefined && typeof line.version === "string")
    m.claudeCodeVersion = line.version;
}
