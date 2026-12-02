// src/parts/policy-default.ts — default `codemode.policy` provider.
//
// Host-side PolicyHook waterfall + Approver, mounted as a Tenon part.
//
// Precedence: deny > ask > allow. The first deny wins immediately; otherwise
// the strongest remaining decision across all hooks wins (ask beats allow).
// Fail-closed: a throwing hook aborts the call (deny), and ask with no
// approver denies.
//
// - `<runId>:<callId>` dedup cache: retries/replays of the same worker call
//   reuse the cached verdict without re-running hooks or re-prompting.
// - Redaction: sensitive arg/result fields are masked before execution and
//   before results return to the sandbox.
// - Approval-pause: an ask verdict parks the host RPC promise inside
//   beforeCall while approver.requestApproval pends; AbortSignal aborts the
//   wait via Tenon's SuspendSignal (fail-closed deny).
import { definePart, SuspendSignal } from "@orkestrate/tenon";
import type { PartDef, TenonContext } from "@orkestrate/tenon";
import { fileURLToPath } from "node:url";

/** Real source path for this PartDef (strips loader cache-busters). */
function sourceFileOf(url: string): string {
  return fileURLToPath(url.split("?")[0]!);
}

// --- Inline contracts (no relative imports: ejected files stay runnable) ---

/** Tool-call identity forwarded from the sandbox worker. */
export interface CallMeta {
  /** Stable per-execute id (daemon exec slot). */
  runId: string;
  /** Worker-side host-call id. */
  callId: string;
  /** Dedup key: `<runId>:<callId>`, stable across suspend/resume. */
  key: string;
  server: string;
  tool: string;
  args: unknown;
  sessionId?: string | null;
  cwd?: string;
  /** True when the tool is annotated read-only. */
  readOnly?: boolean;
  /** True when the worker marked the call safe to run twice. */
  idempotent?: boolean;
}

export type Decision = "allow" | "deny" | "ask";

/** A policy answer for one tool call. */
export interface Verdict {
  decision: Decision;
  reason?: string;
  /** Redacted args to execute with instead of the originals. */
  redactedArgs?: unknown;
}

/** Host-side policy hook: inspect/veto tool calls and results. */
export interface PolicyHook {
  readonly id: string;
  beforeCall?(
    meta: CallMeta,
  ): Promise<Verdict | void> | Verdict | void;
  afterCall?(
    meta: CallMeta,
    result: unknown,
  ): Promise<{ result?: unknown; verdict?: Verdict } | void> | { result?: unknown; verdict?: Verdict } | void;
}

/** Human (or automated) approver for `ask` verdicts. */
export interface Approver {
  requestApproval(meta: CallMeta): Promise<"allow" | "deny">;
}

/** Host services mounted at `codemode.host` (best-effort: unused here, but
 * resolving keeps ejected copies wired to the host slot like every part). */
export type PolicyHostServices = {
  sandbox?: unknown;
  pool?: unknown;
  artifacts?: unknown;
  compileScript?: unknown;
};

function hostOf(ctx: TenonContext): PolicyHostServices {
  try {
    return ctx.use<PolicyHostServices>("codemode.host");
  } catch {
    return {};
  }
}

export const POLICY_PART_ID = "policy.default" as const;
export const POLICY_SLOT_ID = "codemode.policy" as const;

export type { Approver, CallMeta, Decision, PolicyHook, Verdict };

const SENSITIVE_KEY_RE = /auth|token|key|secret|cookie|session|bearer|password|credential|api[-_ ]?key/i;
const SENSITIVE_QUERY_RE = /key|token|secret|auth|pass|sig|credential/i;
const PLACEHOLDER_RE = /\{env:[^}]+\}|\{file:[^}]+\}|\$\{[^}]+\}/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function redactStringValue(key: string, value: string): string {
  if (SENSITIVE_KEY_RE.test(key) && value && !PLACEHOLDER_RE.test(value)) return "<redacted>";
  return value;
}

/** Deep-clone with sensitive fields masked. Never mutates the input. */
export function redactValue<T>(value: T, keyHint = ""): T {
  if (typeof value === "string") {
    if (keyHint && SENSITIVE_KEY_RE.test(keyHint) && value && !PLACEHOLDER_RE.test(value)) {
      return "<redacted>" as T;
    }
    if (!keyHint) return redactUrl(value) as T;
    // URL-valued fields (e.g. { url: "https://svc/?token=..." }) must not
    // carry credentials into worker-visible results: redact query/userinfo.
    if (value.includes("://")) return redactUrl(value) as T;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v)) as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Route strings through redactValue (not just the key-name check) so
      // URL-valued fields also get query/userinfo redaction.
      out[k] = redactValue(v, k);
    }
    return out as T;
  }
  return value;
}

/** Mask sensitive query params in URL strings (placeholders preserved). */
export function redactUrlQuery(url: string): string {
  if (typeof url !== "string" || !url.includes("://")) return url;
  try {
    // Never leak userinfo (username/password) into worker-visible values.
    const u = new URL(url);
    let dirty = false;
    if (u.username || u.password) {
      u.username = "<redacted>";
      u.password = "";
      dirty = true;
    }
    for (const [k, v] of [...u.searchParams.entries()]) {
      if (SENSITIVE_QUERY_RE.test(k) && v && !PLACEHOLDER_RE.test(v)) {
        u.searchParams.set(k, "<redacted>");
        dirty = true;
      }
    }
    return dirty ? u.toString() : url;
  } catch {
    return url;
  }
}

/** Alias: mask sensitive query params in URL strings. */
export const redactUrl = redactUrlQuery;

function rank(d: Decision): number {
  return d === "deny" ? 2 : d === "ask" ? 1 : 0;
}

export type PolicyOptions = {
  hooks?: PolicyHook[];
  approver?: Approver | null;
  /** Dedup entries live this long (default 5 min). */
  dedupTtlMs?: number;
  /** Bound the dedup cache (default 512 entries, LRU-ish eviction). */
  maxDedup?: number;
};

type DedupEntry = { verdict: Verdict; args: unknown; expires: number };

/**
 * Host-side policy engine. Register hooks (ordered) + an optional approver.
 * beforeCall runs the waterfall; afterCall redacts results.
 */
export class PolicyEngine {
  private hooks: PolicyHook[] = [];
  private approver: Approver | null;
  private dedup = new Map<string, DedupEntry>();
  private dedupTtlMs: number;
  private maxDedup: number;

  constructor(opts: PolicyOptions = {}) {
    this.hooks = [...(opts.hooks ?? [])];
    this.approver = opts.approver ?? null;
    this.dedupTtlMs = opts.dedupTtlMs ?? 5 * 60 * 1000;
    this.maxDedup = opts.maxDedup ?? 512;
  }

  addHook(hook: PolicyHook): () => void {
    this.hooks.push(hook);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const i = this.hooks.indexOf(hook);
      if (i >= 0) this.hooks.splice(i, 1);
    };
  }

  setApprover(a: Approver | null): void {
    this.approver = a;
  }

  /** Forget one cached verdict (e.g. after explicit user revocation). */
  forget(key: string): void {
    this.dedup.delete(key);
  }

  clearCache(): void {
    this.dedup.clear();
  }

  private getCached(key: string): DedupEntry | undefined {
    const e = this.dedup.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.dedup.delete(key);
      return undefined;
    }
    // LRU touch.
    this.dedup.delete(key);
    this.dedup.set(key, e);
    return e;
  }

  private putCached(key: string, verdict: Verdict, args: unknown): void {
    this.dedup.delete(key);
    while (this.dedup.size >= this.maxDedup) {
      const oldest = this.dedup.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.dedup.delete(oldest);
    }
    this.dedup.set(key, { verdict, args, expires: Date.now() + this.dedupTtlMs });
  }

  /**
   * Run the beforeCall waterfall. Resolves with the winning verdict + the
   * (possibly redacted) args to execute with. Rejects fail-closed on deny,
   * on hook throw, on ask-without-approver, or on abort while parked
   * (abort raises SuspendSignal).
   */
  async beforeCall(
    meta: CallMeta,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ verdict: Verdict; args: unknown }> {
    if (opts.signal?.aborted) throw new SuspendSignal("approval aborted", { key: meta.key });
    const cached = this.getCached(meta.key);
    if (cached) {
      // Idempotency dedup: same <runId>:<callId> reuses the verdict/args.
      // A cached DENY must keep denying: returning it normally would let a
      // retried call bypass the denial (callers only read args, not verdicts).
      if (cached.verdict.decision === "deny") {
        throw new Error(`Policy denied ${meta.server}.${meta.tool}: ${cached.verdict.reason ?? "denied"}`);
      }
      return { verdict: cached.verdict, args: cached.args };
    }
    let winner: Verdict = { decision: "allow" };
    for (const hook of this.hooks) {
      if (!hook.beforeCall) continue;
      let v: Verdict | void;
      try {
        v = await hook.beforeCall({ ...meta });
      } catch (e) {
        // Fail-closed: throwing hooks deny the call.
        const verdict: Verdict = {
          decision: "deny",
          reason: `policy hook "${hook.id}" threw: ${e instanceof Error ? e.message : String(e)}`,
        };
        this.putCached(meta.key, verdict, meta.args);
        throw new Error(`Policy denied ${meta.server}.${meta.tool}: ${verdict.reason}`);
      }
      if (!v) continue;
      if (v.decision === "deny") {
        const verdict: Verdict = { decision: "deny", reason: v.reason ?? `denied by "${hook.id}"` };
        this.putCached(meta.key, verdict, meta.args);
        throw new Error(`Policy denied ${meta.server}.${meta.tool}: ${verdict.reason}`);
      }
      if (rank(v.decision) > rank(winner.decision)) {
        winner = { decision: v.decision, reason: v.reason ?? `hook "${hook.id}"`, ...(v.redactedArgs !== undefined ? { redactedArgs: v.redactedArgs } : {}) };
      } else if (v.redactedArgs !== undefined && winner.redactedArgs === undefined) {
        winner = { ...winner, redactedArgs: v.redactedArgs };
      }
    }
    // Redact args before execution (defense in depth, even on allow).
    const redactedArgs = redactValue(meta.args);
    const execArgs = winner.redactedArgs !== undefined ? redactValue(winner.redactedArgs) : redactedArgs;

    if (winner.decision === "ask") {
      if (!this.approver) {
        const verdict: Verdict = { decision: "deny", reason: "approval requested but no approver configured (fail-closed)" };
        this.putCached(meta.key, verdict, meta.args);
        throw new Error(`Policy denied ${meta.server}.${meta.tool}: ${verdict.reason}`);
      }
      // Approval-pause: park the host RPC promise while approval pends.
      const answer = await this.parkForApproval(meta, opts.signal);
      if (answer !== "allow") {
        const verdict: Verdict = { decision: "deny", reason: winner.reason ?? "approval denied" };
        this.putCached(meta.key, verdict, meta.args);
        throw new Error(`Policy denied ${meta.server}.${meta.tool}: ${verdict.reason}`);
      }
      winner = { decision: "allow", reason: `approved: ${winner.reason ?? ""}`.trim() };
    }
    const verdict: Verdict = winner;
    this.putCached(meta.key, verdict, execArgs);
    return { verdict, args: execArgs };
  }

  private parkForApproval(meta: CallMeta, signal?: AbortSignal): Promise<"allow" | "deny"> {
    const approver = this.approver;
    if (!approver) return Promise.resolve("deny");
    return new Promise<"allow" | "deny">((resolve, reject) => {
      let settled = false;
      const done = (v: "allow" | "deny"): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(new SuspendSignal("approval aborted", { key: meta.key }));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      void Promise.resolve()
        .then(() => approver.requestApproval({ ...meta }))
        .then((v) => done(v === "allow" ? "allow" : "deny"))
        .catch(() => done("deny"));
    });
  }

  /**
   * Run afterCall hooks + redact the result before it returns to the sandbox.
   * Never throws: redaction is best-effort, hook errors are swallowed
   * fail-closed-safe (result already executed; denial is recorded, not applied).
   */
  async afterCall(meta: CallMeta, result: unknown): Promise<{ result: unknown; verdict?: Verdict }> {
    let out = redactValue(result);
    let verdict: Verdict | undefined;
    for (const hook of this.hooks) {
      if (!hook.afterCall) continue;
      try {
        const r = await hook.afterCall({ ...meta }, out);
        if (r?.result !== undefined) out = redactValue(r.result);
        if (r?.verdict && rank(r.verdict.decision) > rank(verdict?.decision ?? "allow")) {
          verdict = r.verdict;
        }
      } catch { /* afterCall hooks must never break result delivery */ }
    }
    return verdict ? { result: out, verdict } : { result: out };
  }
}

/** Structural check for the policy contract. */
export function isPolicyApi(v: unknown): v is PolicyEngine {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return typeof p["beforeCall"] === "function" && typeof p["afterCall"] === "function";
}

/** Allow-everything hook (the default when no policy is configured). */
export const allowAllHook: PolicyHook = {
  id: "policy.allow-all",
};

/** Deny everything matching server/tool prefixes (static blocklist). */
export function denyHook(id: string, patterns: string[], reason?: string): PolicyHook {
  return {
    id,
    beforeCall: (meta) => {
      const name = `${meta.server}.${meta.tool}`;
      if (patterns.some((p) => name === p || name.startsWith(p) || meta.server === p)) {
        return { decision: "deny", reason: reason ?? `blocked by "${id}"` };
      }
    },
  };
}

/** Build the default policy PartDef. */
export function createPolicyPart(opts: PolicyOptions = {}): PartDef<PolicyEngine> {
  return definePart<PolicyEngine>({
    id: POLICY_PART_ID,
    slot: POLICY_SLOT_ID,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: sourceFileOf(import.meta.url),
    create: (ctx: TenonContext): PolicyEngine => {
      void hostOf(ctx);
      return new PolicyEngine(opts);
    },
  });
}

/** Default export: what eject emits and swap loads. */
export default createPolicyPart();
