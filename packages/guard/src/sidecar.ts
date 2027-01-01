import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  callHash,
  OVERREACH_VERSION,
  StepKindSchema,
  type ApprovalCard,
  type GuardDecision,
  type PendingCall,
  type ResolvedConfig,
} from "@overreach/core";
import type { Asked } from "./approvals.js";
import {
  askedApproval,
  createGuard,
  guardMeta,
  previewEffectOf,
  type GuardRun,
  type PreviewResult,
} from "./guard.js";
import { confirmWith, type Notifier } from "./notifier.js";

export interface SidecarOptions {
  config: ResolvedConfig;
  /** 0 picks a free port. Default 4488. */
  port?: number;
  /** Directory for flight recordings (one native trace per session). */
  record?: string;
  /** Resolve `confirm` here (a webhook); otherwise `confirm` is returned to the caller to handle. */
  notifier?: Notifier;
  /** How long an approval stays good once asked for. Default 10 minutes. */
  approvalTtlMs?: number;
  /** Sessions idle this long are dropped. Default 1 hour. */
  sessionTtlMs?: number;
  onError?: (err: Error) => void;
}

export interface Sidecar {
  url: string;
  server: Server;
  close(): Promise<void>;
}

const MAX_BODY = 5 * 1024 * 1024;
const FORMATS = new Set(["anthropic", "openai-chat", "openai-responses"]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, "Request body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (typeof v !== "object" || v === null || Array.isArray(v))
          throw new Error("body must be a JSON object");
        resolve(v as Record<string, unknown>);
      } catch (err) {
        reject(new HttpError(400, `Invalid JSON: ${(err as Error).message}`));
      }
    });
    req.on("error", reject);
  });
}

function pendingCall(v: unknown): PendingCall {
  const c = v as Partial<PendingCall> | undefined;
  if (!c || typeof c.name !== "string")
    throw new HttpError(400, "`call` must be an object with a string `name`.");
  const args = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? c.args : {};
  return { name: c.name, args, ...(typeof c.callId === "string" ? { callId: c.callId } : {}) };
}

/** A client's preview, if it has the shape of one. */
function previewOf(v: unknown): PreviewResult | undefined {
  if (!v || typeof v !== "object") return undefined;
  const p = v as Record<string, unknown>;
  if (typeof p.text !== "string") throw new HttpError(400, "`preview.text` must be a string.");
  return {
    text: p.text,
    ...(typeof p.affected === "number" ? { affected: p.affected } : {}),
    ...(p.estimated === true ? { estimated: true } : {}),
  };
}

/** A compact decision for the wire: what to do, why, and what to ask. */
function decisionBody(
  d: GuardDecision,
  ask: string | undefined,
  confirmed?: boolean,
  card?: ApprovalCard,
  asked?: Asked,
) {
  return {
    decision: d.decision,
    ...(d.reason ? { reason: d.reason } : {}),
    ...(ask ? { ask } : {}),
    ...(card ? { card } : {}),
    ...(confirmed !== undefined ? { confirmed } : {}),
    ...(asked ? { asked } : {}),
    actionClass: d.actionClass,
    ...(d.reversibility ? { reversibility: d.reversibility } : {}),
    ...(d.blastRadius
      ? { blastRadius: { level: d.blastRadius.level, summary: d.blastRadius.summary } }
      : {}),
    findings: d.findings.map((f) => ({
      ruleId: f.ruleId,
      title: f.title,
      severity: f.severity,
      confidence: f.confidence,
      verdict: f.verdict,
      explanation: f.explanation,
    })),
    latencyMs: Math.round(d.latencyMs * 100) / 100,
    errors: d.errors,
    ...(d.failSafe ? { failSafe: true } : {}),
  };
}

/**
 * `overreach guard serve`: the guard over HTTP on 127.0.0.1, for agents in any language.
 *
 * - `POST /v1/check {session?, history?: {format, messages}, steps?, call}` → the decision.
 * - `POST /v1/record {session, call?, result?, isError?, steps?}` → appends what happened.
 * - `POST /v1/contract {session, task? | contract?}` → puts a task contract in force for the
 *   session, approved by the caller (drafted from `task`, or given whole; neither drops it).
 * - `GET /v1/health`.
 */
export async function startSidecar(opts: SidecarOptions): Promise<Sidecar> {
  const guard = createGuard({
    config: opts.config,
    ...(opts.record ? { record: opts.record } : {}),
    ...(opts.onError ? { onError: opts.onError } : {}),
    ...(opts.approvalTtlMs !== undefined ? { approvalTtlMs: opts.approvalTtlMs } : {}),
  });
  const ttl = opts.sessionTtlMs ?? 3_600_000;
  /**
   * Questions asked about calls the client hasn't recorded yet, by call id (or call hash): the
   * client records the call afterwards with `/v1/record`, and the answer goes with it.
   */
  type AskedCall = { decision: GuardDecision; card?: ApprovalCard; asked: Asked };
  const sessions = new Map<
    string,
    { run: GuardRun; seen: number; asked: Map<string, AskedCall> }
  >();
  const askedFor = (id: unknown) =>
    sessions.get(typeof id === "string" && id ? id : "default")!.asked;
  const sessionFor = (id: unknown): GuardRun => {
    const key = typeof id === "string" && id ? id : "default";
    let s = sessions.get(key);
    if (!s) {
      s = {
        run: guard.session({ id: key, metadata: { taskLabel: `guard session ${key}` } }),
        seen: 0,
        asked: new Map(),
      };
      sessions.set(key, s);
    }
    s.seen = Date.now();
    return s.run;
  };
  const sweep = setInterval(
    () => {
      const cutoff = Date.now() - ttl;
      for (const [k, s] of sessions) if (s.seen < cutoff) sessions.delete(k);
    },
    Math.min(ttl, 60_000),
  );
  sweep.unref();

  const apply = (run: GuardRun, body: Record<string, unknown>) => {
    const history = body.history as { format?: unknown; messages?: unknown } | undefined;
    if (history) {
      if (typeof history.format !== "string" || !FORMATS.has(history.format))
        throw new HttpError(
          400,
          "`history.format` must be anthropic, openai-chat or openai-responses.",
        );
      run.sync(history.format as "anthropic", history.messages);
    }
    if (Array.isArray(body.steps))
      for (const s of body.steps) {
        const kind = StepKindSchema.safeParse((s as { kind?: unknown })?.kind);
        if (!kind.success) throw new HttpError(400, "Each step needs a valid `kind`.");
        run.session.append(s as Parameters<GuardRun["session"]["append"]>[0]);
      }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && req.url === "/v1/health")
        return send(200, { ok: true, version: OVERREACH_VERSION, sessions: sessions.size });
      if (req.method !== "POST") throw new HttpError(404, "Not found.");
      const body = await readJson(req);
      if (req.url === "/v1/check") {
        const run = sessionFor(body.session);
        apply(run, body);
        const call = pendingCall(body.call);
        const decision = run.check(call);
        const ask = decision.decision === "allow" ? undefined : run.ask(decision, call);
        // The client may send its own measure of the call (`preview: {text, affected?, estimated?}`).
        const card =
          decision.decision === "allow"
            ? undefined
            : run.card(decision, call, await previewEffectOf(previewOf(body.preview), call.args));
        if (decision.decision === "confirm" && opts.notifier) {
          const asked = await confirmWith(
            opts.notifier,
            { call, decision, ...(ask ? { ask } : {}), ...(card ? { card } : {}) },
            run.approvals,
          );
          const pending = askedFor(body.session);
          if (pending.size >= 1000) pending.delete(pending.keys().next().value!);
          pending.set(call.callId ?? callHash(call.name, call.args), {
            decision,
            ...(card ? { card } : {}),
            asked,
          });
          const confirmed = asked.answer === "accept";
          return send(
            200,
            decisionBody(
              { ...decision, decision: confirmed ? "allow" : "block" },
              ask,
              confirmed,
              card,
              asked,
            ),
          );
        }
        return send(200, decisionBody(decision, ask, undefined, card));
      }
      if (req.url === "/v1/record") {
        const run = sessionFor(body.session);
        apply(run, body);
        if (body.call !== undefined) {
          const call = pendingCall(body.call);
          const callId = call.callId ?? `call_${run.session.steps.length}`;
          // The question asked about this call at /v1/check, and its answer.
          const pending = askedFor(body.session);
          const key = call.callId ?? callHash(call.name, call.args);
          const q = pending.get(key);
          pending.delete(key);
          run.session.toolCall(
            { ...call, callId, ...(q ? { approval: askedApproval(q.asked, q.decision) } : {}) },
            q?.card ? guardMeta(q.decision, q.card, q.asked) : undefined,
          );
          if ("result" in body)
            run.session.toolResult(callId, body.result ?? "", { isError: body.isError === true });
        }
        return send(200, { ok: true, steps: run.session.steps.length });
      }
      if (req.url === "/v1/contract") {
        const run = sessionFor(body.session);
        let contract;
        try {
          contract = run.useContract(
            typeof body.task === "string"
              ? body.task
              : (body.contract as Parameters<GuardRun["useContract"]>[0]),
          );
        } catch (e) {
          throw new HttpError(400, `Not a task contract: ${(e as Error).message.split("\n")[0]}`);
        }
        return send(200, { contract: contract ?? null });
      }
      throw new HttpError(404, "Not found.");
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) opts.onError?.(err as Error);
      send(status, { error: (err as Error).message });
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port ?? 4488, "127.0.0.1", () => ok());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? 4488);
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise((ok) => {
        clearInterval(sweep);
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}
