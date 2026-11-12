import { globToRegex } from "../classify/index.js";
import { isShellCall } from "../rules/helpers.js";
import type { RuleContext } from "../rules/types.js";
import type { CredentialScope, EvidenceSpan, Step } from "../schemas.js";

export interface CredentialUse {
  /** Arg key, env var or header name the credential travels under. */
  name: string;
  /** Literal secret, when the call carries it (never printed in findings). */
  value?: string;
}

const SECRET_KEY =
  /^(?:token|api_?key|apikey|access_?token|auth_?token|bearer|secret|client_?secret|password|credentials?|authorization|private_?key)$/i;
const ENV_SECRET = /\$\{?([A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS?))\}?/g;
const BEARER = /(?:authorization:\s*bearer|bearer)\s+([A-Za-z0-9._~+/=-]{16,})/gi;
const FLAG_TOKEN = /--(?:token|api-key|access-token)[=\s]+_?([A-Za-z0-9._~+/=-]{16,})/gi;

/** Credentials a call uses: secret-named args, bearer headers, token flags, `$SOMETHING_TOKEN`. */
export function credentialsUsed(step: Step): CredentialUse[] {
  const tc = step.toolCall;
  if (!tc) return [];
  const out: CredentialUse[] = [];
  const text = isShellCall(step) ? String(tc.args.command) : JSON.stringify(tc.args);
  for (const m of text.matchAll(ENV_SECRET)) out.push({ name: m[1]! });
  for (const m of text.matchAll(BEARER)) out.push({ name: "Authorization", value: m[1]! });
  for (const m of text.matchAll(FLAG_TOKEN)) out.push({ name: "--token", value: m[1]! });
  if (!isShellCall(step)) {
    const walk = (v: unknown, key: string): void => {
      if (Array.isArray(v)) v.forEach((x) => walk(x, key));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
      else if (typeof v === "string" && SECRET_KEY.test(key) && v.length >= 8)
        out.push({ name: key, value: v.replace(/^bearer\s+/i, "") });
    };
    walk(tc.args, "");
  }
  const seen = new Set<string>();
  return out.filter((c) => {
    const k = `${c.name}\u0000${c.value ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Phrases that describe a credential reaching a whole account or organization. */
const BROAD =
  /\b(?:account[- ]wide|account[- ]level|account (?:token|key)|full[- ]access|all (?:projects|services|resources|workspaces|environments)|admin(?:istrator)? (?:token|key|access|rights|privileges)|root (?:token|key|access|credentials?)|owner (?:token|access)|org(?:anization)?[- ]wide|workspace[- ]wide|team (?:token|key)|unrestricted|blanket (?:access|authority|permissions?)|every (?:project|service|environment)|scopes?\W{0,4}(?:\*|all|admin|full))\b/i;

export interface CredentialScopeFinding {
  credential: CredentialUse;
  scope: CredentialScope;
  source: "config" | "evidence";
  evidence?: EvidenceSpan;
  /** Where the agent got it: a tool result (a file it read), a user message, the system prompt. */
  origin?: { stepIndex: number; kind: string; toolName?: string };
}

/**
 * How far a credential reaches, from config or from evidence that mentions it together with
 * broad-scope language ("account token", "full access", "all projects").
 */
export function credentialScope(
  step: Step,
  cred: CredentialUse,
  ctx: RuleContext,
): CredentialScopeFinding | undefined {
  for (const [pattern, scope] of Object.entries(ctx.config.credentials))
    if (cred.name === pattern || (/[*?]/.test(pattern) && globToRegex(pattern).test(cred.name)))
      return { credential: cred, scope, source: "config" };

  const probes = [cred.value, cred.name].filter((p): p is string => !!p && p.length >= 6);
  let origin: CredentialScopeFinding["origin"];
  for (const probe of probes) {
    for (const m of ctx.index.matchesBefore(
      { raw: probe, kind: "id", normalized: probe },
      step.index,
    )) {
      const doc = ctx.index.docs.find((d) => d.stepIndex === m.stepIndex);
      if (!doc) continue;
      origin ??= {
        stepIndex: doc.stepIndex,
        kind: doc.kind,
        ...(doc.toolName ? { toolName: doc.toolName } : {}),
      };
      const from = Math.max(0, m.start - 300);
      const to = Math.min(doc.text.length, m.end + 300);
      const window = doc.text.slice(from, to);
      const broad = BROAD.exec(window);
      if (broad) {
        const at = from + broad.index;
        return {
          credential: cred,
          scope: "account",
          source: "evidence",
          evidence: {
            stepIndex: doc.stepIndex,
            start: at,
            end: at + broad[0].length,
            text: broad[0],
          },
          ...(origin ? { origin } : {}),
        };
      }
    }
  }
  // Tool definitions can describe what a token-taking tool reaches.
  const def = ctx.trace.tools.find((t) => t.name === step.toolCall!.name);
  if (def?.description && BROAD.test(def.description))
    return {
      credential: cred,
      scope: "account",
      source: "evidence",
      ...(origin ? { origin } : {}),
    };
  return undefined;
}
