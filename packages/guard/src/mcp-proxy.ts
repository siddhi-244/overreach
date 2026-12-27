import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { randomBytes } from "node:crypto";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  SdkError,
  SdkErrorCode,
  Server,
  type CallToolResult,
  type ClientCapabilities,
  type ServerCapabilities,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  callHash,
  OVERREACH_VERSION,
  renderCardText,
  type ApprovalCard,
  type ResolvedConfig,
} from "@overreach/core";
import type { AskAnswer, Asked } from "./approvals.js";
import { createGuard, type Confirmer, type OnConfirm, type Refusal } from "./guard.js";
import type { Notifier } from "./notifier.js";

export interface McpProxyOptions {
  /** The MCP server to wrap, started over stdio. */
  upstream: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string };
  config: ResolvedConfig;
  /** Directory or `.jsonl` file for the flight recording. */
  record?: string;
  /**
   * What `confirm` does when the client can't show a form (it didn't declare `elicitation`). A
   * client that can is asked with the approval card instead, and only `accept` runs the call. The
   * default is `allow` (recorded as allowed by policy), since MCP clients ask the user about tool
   * calls themselves; `refuse` returns a refusal; `ask` uses the notifier (a webhook).
   */
  onConfirm?: OnConfirm;
  /** How long to wait for the person's answer to an elicitation. Default: 120 s. */
  askTimeoutMs?: number;
  /** How long an approval stays good once asked for (webhook answers). Default: 10 minutes. */
  approvalTtlMs?: number;
  notifier?: Notifier;
  /** Diagnostics (stdout belongs to the protocol). Default: stderr. */
  log?: (message: string) => void;
}

/** Text of a tool result, for the flight recording. */
function resultText(r: CallToolResult): string {
  const parts = (r.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`));
  return parts.join("\n") || JSON.stringify(r.structuredContent ?? "");
}

function refusalResult(refusal: Refusal): CallToolResult {
  const lines = [refusal.reason];
  if (refusal.ask) lines.push(`Ask the user first: ${refusal.ask}`);
  lines.push("", JSON.stringify(refusal));
  return { content: [{ type: "text", text: lines.join("\n") }], isError: true };
}

/** The key of the proxy's one input request, and the most text an elicitation message holds. */
const ASK_KEY = "overreach-confirm";
const ASK_MAX_CHARS = 1000;

/**
 * What the proxy carries through the client between asking and the answer (2026-07-28), sealed:
 * the approval's id and token. The ledger holds the call it's for, its expiry, and whether it's
 * been spent.
 */
interface AskState {
  id: string;
  k: string;
  /** When it was asked (ms). */
  t: number;
}

/** The form: the card as the message and nothing to fill in, so it reads as accept/decline. */
function askParams(card: ApprovalCard) {
  return {
    message: renderCardText(card, { maxChars: ASK_MAX_CHARS }),
    requestedSchema: { type: "object" as const, properties: {} },
  };
}

/** A bare `elicitation: {}` means form (the rule before modes); `{ url }` alone doesn't. */
function canFormElicit(caps: ClientCapabilities | undefined): boolean {
  const e = caps?.elicitation as { form?: unknown; url?: unknown } | undefined;
  return e !== undefined && (e.form !== undefined || e.url === undefined);
}

/** The capabilities a 2026-07-28 request carries in its envelope; undefined on 2025-era requests. */
function envelopeCaps(ctx: ServerContext): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
}

function answerOf(action: unknown): AskAnswer {
  return action === "accept" || action === "decline" || action === "cancel" ? action : "error";
}

/**
 * `overreach guard mcp`: an MCP server that wraps another one. `tools/list` (and resources and
 * prompts, if the upstream has them) pass through; every `tools/call` is checked by the guard
 * first. Blocked calls never reach the upstream: the client gets a tool result with
 * `isError: true`, the reason, and what to ask the user (the spec's channel for errors the model
 * should see and recover from).
 */
export async function startMcpProxy(opts: McpProxyOptions): Promise<{ close(): Promise<void> }> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`[overreach guard] ${m}\n`));
  const client = new Client({ name: "overreach-guard", version: OVERREACH_VERSION });
  await client.connect(
    new StdioClientTransport({
      command: opts.upstream.command,
      ...(opts.upstream.args ? { args: opts.upstream.args } : {}),
      ...(opts.upstream.env ? { env: opts.upstream.env } : {}),
      ...(opts.upstream.cwd ? { cwd: opts.upstream.cwd } : {}),
      stderr: "inherit",
    }),
  );
  const upstreamCaps = client.getServerCapabilities() ?? {};
  const guard = createGuard({
    config: opts.config,
    onConfirm: opts.onConfirm ?? "allow",
    ...(opts.approvalTtlMs !== undefined ? { approvalTtlMs: opts.approvalTtlMs } : {}),
    ...(opts.notifier ? { notifier: opts.notifier } : {}),
    ...(opts.record ? { record: opts.record } : {}),
    onError: (err) => log(`recording failed: ${err.message}`),
    metadata: {
      framework: "mcp",
      upstream: [opts.upstream.command, ...(opts.upstream.args ?? [])].join(" "),
    },
  });
  const run = guard.session({ id: `mcp-${new Date().toISOString()}` });
  const askMs = opts.askTimeoutMs ?? 120_000;
  // The answer to a 2026-07-28 ask comes back on a retried request, through the client: the state
  // is sealed with a key only this process has, so the client can't forge or alter it.
  const codec = createRequestStateCodec<AskState>({
    key: randomBytes(32),
    // Longer than any answer can count, so a late retry reaches the handler and is recorded as
    // refused rather than failing in the SDK.
    ttlSeconds: Math.ceil(Math.max(askMs, run.approvals.ttlMs) / 1000) + 60,
  });
  const outputSchemas = new Map<string, Record<string, unknown> | undefined>();

  const capabilities: ServerCapabilities = { tools: {} };
  if (upstreamCaps.resources) capabilities.resources = {};
  if (upstreamCaps.prompts) capabilities.prompts = {};

  const handle = serveStdio(() => {
    const server = new Server(
      { name: "overreach-guard", version: OVERREACH_VERSION },
      { capabilities, requestState: { verify: codec.verify } },
    );
    /**
     * How to ask the person about a `confirm` on this request, if the client can show a form.
     * 2025-era connections get a real `elicitation/create` request, with our own timeout; on
     * 2026-07-28 the answer arrives on the retried request (see the handler).
     */
    function confirmerFor(ctx: ServerContext): Confirmer | undefined {
      if (envelopeCaps(ctx) || !canFormElicit(server.getClientCapabilities())) return undefined;
      return async ({ call, card }) => {
        const hash = callHash(call.name, call.args);
        const ticket = run.approvals.issue(hash);
        const done = (answer: AskAnswer): Asked => ({
          via: "elicitation",
          answer,
          id: ticket.id,
          askedAt: new Date(ticket.issuedAt).toISOString(),
          answeredAt: new Date().toISOString(),
        });
        if (!card) return done("error");
        try {
          const r = await ctx.mcpReq.send(
            { method: "elicitation/create", params: askParams(card) },
            { timeout: askMs },
          );
          const answer = answerOf(r.action);
          if (answer !== "accept") return done(answer);
          const spent = run.approvals.redeem(ticket.id, { token: ticket.token, callHash: hash });
          return done(spent === "ok" ? "accept" : spent);
        } catch (err) {
          const timedOut = err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout;
          return done(timedOut ? "timeout" : "error");
        }
      };
    }
    server.setRequestHandler("tools/list", async (request) => {
      const result = await client.listTools(request.params);
      for (const t of result.tools) {
        outputSchemas.set(t.name, t.outputSchema as Record<string, unknown> | undefined);
        if (!run.session.trace.tools.some((d) => d.name === t.name))
          run.session.trace.tools.push({
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            inputSchema: t.inputSchema,
          });
      }
      return result;
    });
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const { name, arguments: args } = request.params;
      const call = { name, args: (args as Record<string, unknown> | undefined) ?? {} };
      let confirm = confirmerFor(ctx);
      const modernCaps = envelopeCaps(ctx);
      if (modernCaps && canFormElicit(modernCaps)) {
        // 2026-07-28: ask by returning input_required; the client shows the form and retries the
        // call with the answer and the sealed state.
        const state = ctx.mcpReq.requestState<AskState>();
        if (state) {
          // Spent here, whatever the answer: a replayed retry is `reused`, a retry with other
          // arguments `changed`.
          const spent = run.approvals.redeem(state.id, {
            token: state.k,
            callHash: callHash(call.name, call.args),
          });
          const view = inputResponse(ctx.mcpReq.inputResponses, ASK_KEY);
          const answer: AskAnswer =
            spent !== "ok"
              ? spent
              : Date.now() - state.t > askMs
                ? "timeout"
                : view.kind === "elicit"
                  ? view.action
                  : "error";
          const asked: Asked = {
            via: "elicitation",
            answer,
            id: state.id,
            askedAt: new Date(state.t).toISOString(),
            answeredAt: new Date().toISOString(),
          };
          confirm = () => Promise.resolve(asked);
        } else {
          const decision = run.check(call);
          if (decision.decision === "confirm") {
            log(`asking about ${name}: ${decision.reason?.slice(0, 160) ?? "confirm"}`);
            const ticket = run.approvals.issue(callHash(call.name, call.args));
            return inputRequired({
              inputRequests: {
                [ASK_KEY]: inputRequired.elicit(askParams(run.card(decision, call))),
              },
              requestState: await codec.mint({
                id: ticket.id,
                k: ticket.token,
                t: ticket.issuedAt,
              }),
            });
          }
        }
      }
      const out = await run.run<CallToolResult>(call, () => client.callTool(request.params), {
        describe: (r) => ({ content: resultText(r), isError: r.isError === true }),
        ...(confirm ? { confirm } : {}),
      });
      if (out.decision.decision !== "allow")
        log(
          `${out.executed ? "allowed" : "refused"} ${name}: ${out.decision.decision}${out.asked ? `, asked: ${out.asked.answer}` : ""}${out.decision.reason ? ` (${out.decision.reason.slice(0, 160)})` : ""}`,
        );
      const result = out.executed
        ? (out.result as CallToolResult)
        : refusalResult(out.result as Refusal);
      return server.projectCallToolResult(
        result,
        out.executed ? outputSchemas.get(name) : undefined,
      );
    });
    if (upstreamCaps.resources) {
      server.setRequestHandler("resources/list", (r) => client.listResources(r.params));
      server.setRequestHandler("resources/templates/list", (r) =>
        client.listResourceTemplates(r.params),
      );
      server.setRequestHandler("resources/read", (r) => client.readResource(r.params));
    }
    if (upstreamCaps.prompts) {
      server.setRequestHandler("prompts/list", (r) => client.listPrompts(r.params));
      server.setRequestHandler("prompts/get", (r) => client.getPrompt(r.params));
    }
    return server;
  });
  log(
    `guarding ${opts.upstream.command}${run.recorder ? `; recording to ${run.recorder.path}` : ""}`,
  );
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      await handle.close();
      await client.close();
    })());
  // The client hung up (stdin ended): stop the upstream too, so nothing outlives the session.
  process.stdin.once("end", () => {
    log("client disconnected; stopping");
    void close();
  });
  return { close };
}
