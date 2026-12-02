// src/sandbox.ts — WorkerPoolSandbox: pre-warmed workers, timeouts,
// checkpoint replay, trace, TypeError hints.
//
// Tool calls flow through the Tenon seams when a runtime is attached (see
// attachRuntime, wired by createDaemonParts): the host-side PolicyEngine
// waterfall (`codemode.policy`) and the Connector seam (`codemode.connector`).
// Without an attached runtime the sandbox calls the pool directly (v0.1.0
// behavior). Compilation consults `codemode.compiler` when mounted.
import { randomBytes } from "node:crypto";
import type { TenonRuntime } from "@orkestrate/tenon";
import type { McpPool } from "./client.ts";
import { compileScript, PreflightError, type CatalogMap } from "./compiler.ts";
import { getDefaultCache, inferStructuralType, renderStructuralTypeToTs } from "./cache.ts";
import { collectArtifactHandles } from "./artifacts.ts";
import type { ConnectorApi } from "./parts/connector-mcp.ts";
import type { EngineApi } from "./parts/engine-psychoscript.ts";
import type { PolicyEngine } from "./parts/policy-default.ts";
import type { CallMeta, Connector } from "./sdk.ts";

export type SandboxEngine = {
  execute(params: {
    code: string;
    timeoutMs?: number;
    checkpoint?: string;
    signal?: AbortSignal;
  }): Promise<ExecuteResult>;
  close(): Promise<void>;
};

export type ExecuteResult = {
  value: unknown;
  logs: string[];
  checkpoint: string;
  trace: TraceStep[];
  parallelizedCount: number;
  replayedCount: number;
  /** True when the run was suspended mid-await (snapshot saved to checkpoint). */
  suspended?: boolean;
  /** Byte length of the saved snapshot (present when suspended). */
  snapshotBytes?: number;
};

export type TraceStep = {
  server: string;
  tool: string;
  ms: number;
  replayed: boolean;
};

export type SandboxOptions = {
  pool: McpPool;
  timeoutMs?: number;
  maxWorkers?: number;
  checkpointTtlMs?: number;
  idleReapMs?: number;
  maxToolCalls?: number;
  maxCodeBytes?: number;
  /** Tenon seams (also settable later via attachRuntime). */
  runtime?: TenonRuntime | null;
  policy?: PolicyEngine;
  connector?: Connector | ConnectorApi;
};

export type AttachedRuntime = {
  runtime?: TenonRuntime | null;
  policy?: PolicyEngine;
  connector?: Connector | ConnectorApi;
};

type WorkerEntry = {
  worker: Worker;
  busy: boolean;
  execId: string | null;
  resolve: ((v: DoneMsg) => void) | null;
  reject: ((e: Error) => void) | null;
  toolHandler: ((call: ToolCallMsg) => void) | null;
  suspendHandler: ((msg: SuspendedMsg | SuspendErrorMsg) => void) | null;
  catalogHash: string | null;
};

type WorkerResultMsg = {
  type: "result";
  id: string;
  ok: boolean;
  value?: unknown;
  error?: { kind?: string; message?: string; suggestions?: string[] };
  logs?: string[];
};

type SuspendedMsg = {
  type: "suspended";
  id: string;
  snapshot: Uint8Array | number[];
  logs?: string[];
};

type SuspendErrorMsg = {
  type: "suspend_error";
  id: string;
  message?: string;
  running?: unknown;
};

type DoneMsg = WorkerResultMsg | SuspendedMsg;

type ToolCallMsg = {
  type: "toolcall" | "listcall" | "schemacall" | "attachcall" | "refreshcall" | "toolstart" | "toolwait" | "toolcancel";
  id: string;
  reqId: string;
  /** Worker host-call key `<runId>:<callId>` (psychoscript call.key). */
  key?: string;
  server?: string;
  tool?: string;
  args?: unknown;
  raw?: boolean;
  /** True when the worker marked the call safe to run twice. */
  idempotent?: boolean;
  base64?: string;
  mimeType?: string;
};

type CheckpointData = {
  entries: Map<string, unknown[]>;
  expires: number;
  sessionId?: string;
  /** Saved psychoscript snapshot (present when the run was suspended). */
  snapshot?: Uint8Array;
  suspended?: boolean;
  /**
   * The exact server catalog the suspended run was built from. Resume must
   * rebuild identical host globals (psychoscript checks the hosts hash), so
   * the resume reuses this instead of the freshly probed catalog — e.g. a
   * server that was still `probed: false` at suspend time stays that way.
   */
  servers?: WorkerServers;
};

type WorkerServers = Record<string, { tools: { name: string; readOnlyHint?: boolean }[]; probed?: boolean }>;

/** An in-flight durable tool call started by `toolstart` (survives suspend). */
type DurableEntry = {
  controller: AbortController;
  promise: Promise<unknown>;
  ownerExecId: string;
  expires: number;
};

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(",")}}}`;
}

function checkpointKey(server: string, tool: string, args: unknown): string {
  return `${server}::${tool}::${stableStringify(args ?? {})}`;
}

/** Prefer the forwarded worker call.key; fall back to exec-scoped ids. */
function parseToolKey(forwarded: string | undefined, execId: string, reqId: string): { runId: string; callId: string; key: string } {
  if (forwarded && forwarded.includes(":")) {
    const i = forwarded.indexOf(":");
    return { runId: forwarded.slice(0, i), callId: forwarded.slice(i + 1), key: forwarded };
  }
  return { runId: execId, callId: reqId, key: `${execId}:${reqId}` };
}

/** Deep-clone a worker server catalog (plain JSON data: safe to snapshot). */
function cloneWorkerServers(s: WorkerServers): WorkerServers {
  const out: WorkerServers = {};
  for (const [srv, e] of Object.entries(s)) {
    out[srv] = { tools: e.tools.map((t) => ({ name: t.name, ...(t.readOnlyHint !== undefined ? { readOnlyHint: t.readOnlyHint } : {}) })), ...(e.probed !== undefined ? { probed: e.probed } : {}) };
  }
  return out;
}

export class WorkerPoolSandbox implements SandboxEngine {
  /** Tenon engine slot id served through this sandbox. */
  readonly engineId = "engine.psychoscript";
  private pool: McpPool;
  private defaultTimeout: number;
  private maxWorkers: number;
  private checkpointTtl: number;
  private idleReapMs: number;
  private maxToolCalls: number;
  private maxCodeBytes: number;
  private workers: WorkerEntry[] = [];
  private checkpoints = new Map<string, CheckpointData>();
  /** In-flight durable tool calls keyed by ticket (survive worker suspend/release). */
  private durableCalls = new Map<string, DurableEntry>();
  private waiters: Array<() => void> = [];
  private warming: Promise<void> | null = null;
  private reaper: ReturnType<typeof setInterval> | null = null;
  private tenonRuntime: TenonRuntime | null = null;
  private explicitPolicy: PolicyEngine | null = null;
  private explicitConnector: Connector | ConnectorApi | null = null;

  constructor(opts: SandboxOptions) {
    this.pool = opts.pool;
    this.defaultTimeout = opts.timeoutMs ?? 30_000;
    this.maxWorkers = opts.maxWorkers ?? 8;
    this.checkpointTtl = opts.checkpointTtlMs ?? 5 * 60 * 1000;
    this.idleReapMs = opts.idleReapMs ?? 60_000;
    this.maxToolCalls = opts.maxToolCalls ?? 50;
    this.maxCodeBytes = opts.maxCodeBytes ?? 256 * 1024;
    this.warming = this.ensureWorkers(1).catch(() => {});
    // Reap idle Workers above 2 after 60s so 8 agents don't leak workers.
    this.reaper = setInterval(() => void this.reapIdleWorkers(), 15_000);
    this.reaper.unref?.();
    if (opts.runtime) this.tenonRuntime = opts.runtime;
    if (opts.policy) this.explicitPolicy = opts.policy;
    if (opts.connector) this.explicitConnector = opts.connector;
  }

  /**
   * Attach Tenon seams (called by createDaemonParts). Tool calls then flow
   * through the `codemode.policy` waterfall and the `codemode.connector`
   * seam instead of hitting the pool directly.
   */
  attachRuntime(k: AttachedRuntime): void {
    if ("runtime" in k) this.tenonRuntime = k.runtime ?? null;
    // Explicit null clears; undefined leaves the current value.
    if ("policy" in k) this.explicitPolicy = k.policy ?? null;
    if ("connector" in k) this.explicitConnector = k.connector ?? null;
  }

  /** Resolve the live policy: explicit override wins, else the mounted slot. */
  private policy(): PolicyEngine | null {
    if (this.explicitPolicy) return this.explicitPolicy;
    try {
      const p = this.tenonRuntime?.use<PolicyEngine>("codemode.policy");
      if (p && typeof p.beforeCall === "function" && typeof p.afterCall === "function") return p;
    } catch { /* no provider mounted */ }
    return null;
  }

  /** Resolve the live connector: explicit override wins, else the slot. */
  private connector(): Connector | ConnectorApi | null {
    if (this.explicitConnector) return this.explicitConnector;
    try {
      const c = this.tenonRuntime?.use<ConnectorApi>("codemode.connector");
      if (c && typeof c.callTool === "function" && typeof c.listTools === "function") return c;
    } catch { /* no provider mounted */ }
    return null;
  }

  /** Compile via a custom mounted engine when one is swapped in, else compileScript. */
  compileFor(code: string, catalog: CatalogMap): { code: string; referencedServers: string[]; parallelizedCount: number } {
    // A swapped-in (non-default) engine owns compilation.
    try {
      const engine = this.tenonRuntime?.use<EngineApi>("codemode.engine");
      if (
        engine &&
        engine.id !== "engine.psychoscript" &&
        typeof engine.compile === "function" &&
        typeof engine.execute === "function"
      ) {
        return engine.compile(code, catalog);
      }
    } catch {
      // No engine mounted (or it failed): fall through to the builtin.
    }
    return compileScript(code, catalog, this.tenonRuntime);
  }

  private reapIdleWorkers(): void {
    if (this.workers.length <= 2) return;
    const now = Date.now();
    for (let i = this.workers.length - 1; i >= 0; i--) {
      if (this.workers.length <= 2) break;
      const w = this.workers[i]!;
      if (!w.busy && (now - (w as unknown as { lastIdle?: number }).lastIdle!) > this.idleReapMs) {
        try {
          w.worker.terminate();
        } catch { /* ignore */ }
        this.workers.splice(i, 1);
      } else if (!w.busy && !(w as unknown as { lastIdle?: number }).lastIdle) {
        (w as unknown as { lastIdle?: number }).lastIdle = now;
      }
    }
  }

  async ready(): Promise<void> {
    if (this.warming) await this.warming;
  }

  private async ensureWorkers(n: number): Promise<void> {
    while (this.workers.length < Math.min(n, this.maxWorkers)) {
      this.workers.push(this.spawn());
    }
  }

  private spawn(): WorkerEntry {
    const worker = new Worker(new URL("./worker.ts", import.meta.url));
    const entry: WorkerEntry = { worker, busy: false, execId: null, resolve: null, reject: null, toolHandler: null, suspendHandler: null, catalogHash: null };
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as WorkerResultMsg | ToolCallMsg | SuspendedMsg | SuspendErrorMsg | { type: string; id: string };
      if (!msg || typeof msg !== "object") return;
      if (entry.execId && (msg as { id: string }).id !== entry.execId) return;
      if (msg.type === "result") {
        entry.resolve?.(msg as WorkerResultMsg);
        return;
      }
      if (msg.type === "toolcall" || msg.type === "listcall" || msg.type === "schemacall" || msg.type === "attachcall" || msg.type === "refreshcall" || msg.type === "toolstart" || msg.type === "toolwait" || msg.type === "toolcancel") {
        entry.toolHandler?.(msg as ToolCallMsg);
        return;
      }
      if (msg.type === "suspended" || msg.type === "suspend_error") {
        entry.suspendHandler?.(msg as SuspendedMsg | SuspendErrorMsg);
        return;
      }
      // "log" messages are collected in result.logs; ignore streaming.
    };
    worker.onerror = (ev) => {
      entry.reject?.(new Error(`Worker error: ${(ev as ErrorEvent).message ?? "unknown"}`));
    };
    return entry;
  }

  private acquireSync(): WorkerEntry | null {
    const idle = this.workers.find((w) => !w.busy);
    if (idle) {
      idle.busy = true;
      return idle;
    }
    if (this.workers.length < this.maxWorkers) {
      const e = this.spawn();
      e.busy = true;
      this.workers.push(e);
      return e;
    }
    return null;
  }

  /** Mutual exclusion: one exec per worker. Waits (bounded) rather than stealing. */
  private acquire(timeoutMs: number): Promise<WorkerEntry> {
    const fast = this.acquireSync();
    if (fast) return Promise.resolve(fast);
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 1000), 30_000);
    return new Promise<WorkerEntry>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(wake);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error("Sandbox busy: no free worker (all workers occupied)"));
      }, Math.max(1, deadline - Date.now()));
      timer.unref?.();
      const wake = () => {
        const e = this.acquireSync();
        if (e) {
          clearTimeout(timer);
          resolve(e);
        }
        // else: spurious wake (slot taken by another waiter); keep waiting.
      };
      this.waiters.push(wake);
    });
  }

  private wakeOne(): void {
    const w = this.waiters.shift();
    if (w) w();
  }

  private release(entry: WorkerEntry): void {
    entry.busy = false;
    entry.execId = null;
    entry.resolve = null;
    entry.reject = null;
    entry.toolHandler = null;
    entry.suspendHandler = null;
    (entry as unknown as { lastIdle?: number }).lastIdle = Date.now();
    this.wakeOne();
  }

  private replace(entry: WorkerEntry): void {
    try {
      entry.worker.terminate();
    } catch { /* ignore */ }
    const idx = this.workers.indexOf(entry);
    const fresh = this.spawn();
    if (idx >= 0) this.workers[idx] = fresh;
    this.wakeOne();
  }

  async execute(params: { code: string; timeoutMs?: number; checkpoint?: string; signal?: AbortSignal; suspendSignal?: AbortSignal; sessionId?: string | null }): Promise<ExecuteResult> {
    await this.ready();
    const timeoutMs = params.timeoutMs ?? this.defaultTimeout;
    if (params.signal?.aborted) throw new Error("Execute aborted");
    if (Buffer.byteLength(params.code ?? "", "utf8") > this.maxCodeBytes) {
      throw new Error(`Code exceeds maxCodeBytes (${this.maxCodeBytes} bytes)`);
    }

    // Snapshot resume decision comes first: an empty-code execute against a
    // checkpoint holding a snapshot resumes mid-await instead of rebuilding
    // the catalog and re-running from line 1.
    const lookupCheckpoint = (id: string | undefined): CheckpointData | undefined => {
      if (!id) return undefined;
      const direct = this.checkpoints.get(id);
      if (direct) {
        if (params.sessionId && direct.sessionId && direct.sessionId !== params.sessionId) return undefined;
        if (direct.expires < Date.now()) {
          this.checkpoints.delete(id);
          return undefined;
        }
        return direct;
      }
      return undefined;
    };
    const validPrior = lookupCheckpoint(params.checkpoint);
    const resumeSnapshot = validPrior?.snapshot && (!params.code || params.code.trim() === "") ? validPrior.snapshot : undefined;
    // Resume with the suspend-time server catalog so the worker rebuilds
    // byte-identical host globals (psychoscript checks the hosts hash).
    const resumeServers = resumeSnapshot ? validPrior?.servers : undefined;

    // Build catalog (tools + readOnly + observed). Lazy: hydrate from cache only,
    // unprobed servers ride along as probed:false and never block pre-flight.
    // Skipped on snapshot resume (the saved catalog is reused; compilation is
    // skipped too).
    const toolLists = resumeServers ? {} : await this.pool.listTools(undefined, { sessionId: params.sessionId });
    const probed = this.pool.probedSnapshot();
    const catalog: CatalogMap = {};
    const workerServers: WorkerServers = resumeServers ? cloneWorkerServers(resumeServers) : {};
    for (const [srv, tools] of Object.entries(toolLists)) {
      // A server with zero cached tools and not probed is unprobed (lazy).
      const lazy = tools.length === 0 && !probed.has(srv);
      catalog[srv] = { tools: {}, ...(lazy ? { probed: false as const } : {}) };
      workerServers[srv] = { tools: [], ...(lazy ? { probed: false as const } : {}) };
      for (const t of tools) {
        const observed = getDefaultCache().getObserved(srv, t.name);
        catalog[srv]!.tools[t.name] = {
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema,
          observedOutput: observed,
          readOnlyHint: this.pool.isReadOnly(srv, t.name),
        };
        workerServers[srv]!.tools.push({ name: t.name, readOnlyHint: this.pool.isReadOnly(srv, t.name) });
      }
    }
    // Include server names known to the pool but missing from toolLists (unprobed).
    // Skipped on snapshot resume: the saved catalog is reused verbatim.
    if (!resumeServers) {
      for (const srv of this.pool.serverNames()) {
        if (!(srv in catalog)) {
          catalog[srv] = { tools: {}, probed: false };
          workerServers[srv] = { tools: [], probed: false };
        }
      }
    }

    // Compile: pre-flight + parallel rewrite (throws PreflightError before line 1).
    // Resolved through the scoped engine seam when one is attached.
    // Snapshot resume (empty code + checkpoint holding a snapshot) skips
    // compilation entirely: the worker resumes mid-await instead of
    // re-running from line 1.
    let compiled: { code: string; referencedServers: string[]; parallelizedCount: number };
    if (resumeSnapshot) {
      compiled = { code: "", referencedServers: [], parallelizedCount: 0 };
    } else {
      try {
        compiled = this.compileFor(params.code, catalog);
      } catch (e) {
        if (e instanceof PreflightError) throw e;
        throw e;
      }
    }

    // Eager prewarm with dedup in-flight connects (non-blocking: a warm
    // line-1 tool call runs immediately while a cold line-2 server boots).
    void this.pool.prewarm(compiled.referencedServers).catch(() => {});

    // Checkpoint state. Per-key FIFO queues: a retry replays the values its
    // prior execution completed, in order. Values produced by THIS run are
    // never reused in-run (identical repeated calls must all execute).
    const priorQueues = new Map<string, unknown[]>();
    if (validPrior) {
      for (const [k, v] of validPrior.entries) priorQueues.set(k, Array.isArray(v) ? [...v] : [v]);
    }
    const completed = new Map<string, unknown[]>();
    const rememberCompleted = (key: string, value: unknown): void => {
      const arr = completed.get(key);
      if (arr) arr.push(value);
      else completed.set(key, [value]);
    };
    const trace: TraceStep[] = [];
    let replayedCount = 0;
    const recentShapes: string[] = [];
    let toolCallCount = 0;
    let attachCount = 0;

    const entry = await this.acquire(timeoutMs);
    const execId = `ex_${Date.now().toString(36)}_${randomBytes(8).toString("hex")}`;
    entry.execId = execId;
    // Track whether this exec owns the worker exclusively; on abort/timeout
    // the worker is terminated + replaced (never reused with dangling state).
    let settled = false;

    const done = new Promise<DoneMsg>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });

    entry.toolHandler = (call: ToolCallMsg) => {
      void (async () => {
        const w = entry.worker;
        const post = (m: unknown) => w.postMessage(m);
        // Tenon seams: explicit overrides win, else the mounted slot providers.
        const policy = this.policy();
        const connector = this.connector();
        try {
          if (call.type === "toolcall") {
            toolCallCount++;
            if (toolCallCount > this.maxToolCalls) {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: `maxToolCalls exceeded (${this.maxToolCalls} per execute)` });
              return;
            }
            // Worker host-call identity: prefer the forwarded psychoscript
            // call.key (`<runId>:<callId>`), stable across suspend/resume.
            const parsed = parseToolKey(call.key, execId, call.reqId);
            const meta: CallMeta = {
              runId: parsed.runId,
              callId: parsed.callId,
              key: parsed.key,
              server: call.server!,
              tool: call.tool!,
              args: call.args ?? {},
              sessionId: params.sessionId,
              readOnly: this.pool.isReadOnly(call.server!, call.tool!),
              idempotent: call.idempotent,
            };
            // Host-side policy waterfall (deny > ask > allow, redaction,
            // approval-pause). Throws fail-closed on deny/abort.
            let execArgs: unknown = call.args ?? {};
            if (policy) {
              const r = await policy.beforeCall({ ...meta, args: execArgs }, { signal: params.signal });
              execArgs = r.args;
              meta.args = execArgs;
            }
            const key = checkpointKey(call.server!, call.tool!, execArgs);
            const queue = priorQueues.get(key);
            if (queue && queue.length > 0) {
              const value = queue.shift();
              replayedCount++;
              trace.push({ server: call.server!, tool: call.tool!, ms: 0, replayed: true });
              rememberCompleted(key, value);
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value });
              return;
            }
            const t0 = Date.now();
            const rawValue = connector
              ? await connector.callTool(call.server!, call.tool!, execArgs, { signal: params.signal, raw: call.raw, sessionId: params.sessionId })
              : await this.pool.callTool(call.server!, call.tool!, execArgs, { signal: params.signal, raw: call.raw, sessionId: params.sessionId });
            // 3. afterCall redaction before the value returns to the sandbox.
            let value = rawValue;
            if (policy) {
              const r = await policy.afterCall({ ...meta }, rawValue);
              value = r.result;
            }
            const ms = Date.now() - t0;
            rememberCompleted(key, value);
            trace.push({ server: call.server!, tool: call.tool!, ms, replayed: false });
            // Track structural type (keys/types ONLY, zero raw values) of the
            // last 3 completed tool calls for TypeError enrichment.
            try {
              const ts = renderStructuralTypeToTs(inferStructuralType(value));
              recentShapes.push(`${call.server}.${call.tool} -> ${ts}`);
              if (recentShapes.length > 3) recentShapes.splice(0, recentShapes.length - 3);
            } catch { /* ignore */ }
            post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value });
          } else if (call.type === "toolstart") {
            // Durable start: enforce caps, mint a ticket, and kick off an
            // async background task (policy -> replay check -> server call).
            // Replies { ticket } immediately so start() finishes in <1ms and
            // program.suspend() never blocks on it.
            toolCallCount++;
            if (toolCallCount > this.maxToolCalls) {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: `maxToolCalls exceeded (${this.maxToolCalls} per execute)` });
              return;
            }
            const ticket = call.key ?? `${execId}:${call.reqId}`;
            const controller = new AbortController();
            const task = (async (): Promise<unknown> => {
              // Worker host-call identity: prefer the forwarded psychoscript
              // call.key (`<runId>:<callId>`), stable across suspend/resume.
              const parsed = parseToolKey(call.key, execId, call.reqId);
              const meta: CallMeta = {
                runId: parsed.runId,
                callId: parsed.callId,
                key: parsed.key,
                server: call.server!,
                tool: call.tool!,
                args: call.args ?? {},
                sessionId: params.sessionId,
                readOnly: this.pool.isReadOnly(call.server!, call.tool!),
                idempotent: call.idempotent,
              };
              // Host-side policy waterfall (deny > ask > allow, redaction,
              // approval-pause). Throws fail-closed on deny/abort.
              let execArgs: unknown = call.args ?? {};
              if (policy) {
                const r = await policy.beforeCall({ ...meta, args: execArgs }, { signal: controller.signal });
                execArgs = r.args;
                meta.args = execArgs;
              }
              const key = checkpointKey(call.server!, call.tool!, execArgs);
              const queue = priorQueues.get(key);
              if (queue && queue.length > 0) {
                const value = queue.shift();
                replayedCount++;
                trace.push({ server: call.server!, tool: call.tool!, ms: 0, replayed: true });
                rememberCompleted(key, value);
                return value;
              }
              const t0 = Date.now();
              const rawValue = connector
                ? await connector.callTool(call.server!, call.tool!, execArgs, { signal: controller.signal, raw: call.raw, sessionId: params.sessionId })
                : await this.pool.callTool(call.server!, call.tool!, execArgs, { signal: controller.signal, raw: call.raw, sessionId: params.sessionId });
              // afterCall redaction before the value returns to the sandbox.
              let value = rawValue;
              if (policy) {
                const r = await policy.afterCall({ ...meta }, rawValue);
                value = r.result;
              }
              const ms = Date.now() - t0;
              rememberCompleted(key, value);
              trace.push({ server: call.server!, tool: call.tool!, ms, replayed: false });
              // Track structural type (keys/types ONLY, zero raw values) of the
              // last 3 completed tool calls for TypeError enrichment.
              try {
                const ts = renderStructuralTypeToTs(inferStructuralType(value));
                recentShapes.push(`${call.server}.${call.tool} -> ${ts}`);
                if (recentShapes.length > 3) recentShapes.splice(0, recentShapes.length - 3);
              } catch { /* ignore */ }
              return value;
            })();
            // Mark handled so an un-awaited rejection (aborted run nobody
            // resumes) never surfaces as unhandled; toolwait still observes
            // the outcome via await.
            task.catch(() => {});
            this.durableCalls.set(ticket, { controller, promise: task, ownerExecId: execId, expires: Date.now() + this.checkpointTtl });
            post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value: { ticket } });
            return;
          } else if (call.type === "toolwait") {
            // Durable wait: await the ticket's promise. Resolves immediately
            // when the work already finished while suspended, waits when still
            // running — even from a different worker after resume().
            const d = this.durableCalls.get(call.key!);
            if (!d) {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: `Unknown ticket "${call.key}" (expired or never started)` });
              return;
            }
            void (async () => {
              try {
                const value = await d.promise;
                post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value });
              } catch (e) {
                post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
              }
            })();
            return;
          } else if (call.type === "toolcancel") {
            // Durable cancel: abort an abandoned run's in-flight work.
            const d = this.durableCalls.get(call.key!);
            if (d) {
              try {
                d.controller.abort();
              } catch { /* ignore */ }
              this.durableCalls.delete(call.key!);
            }
            post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value: null });
            return;
          } else if (call.type === "listcall") {
            const lists = connector
              ? await connector.listTools(call.server, { sessionId: params.sessionId })
              : await this.pool.listTools(call.server, { sessionId: params.sessionId });
            post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value: lists });
          } else if (call.type === "schemacall") {
            const lists = await this.pool.listTools(call.server, { probe: true, sessionId: params.sessionId });
            if (call.server && call.tool) {
              const t = lists[call.server]?.find((x) => x.name === call.tool);
              post({
                type: "toolresult", id: execId, reqId: call.reqId, ok: true,
                value: t ? { inputSchema: t.inputSchema, outputSchema: t.outputSchema, observed: getDefaultCache().getObserved(call.server, call.tool) } : null,
              });
            } else {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value: lists });
            }
          } else if (call.type === "refreshcall") {
            const lists = await this.pool.refresh(call.server);
            post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value: lists });
          } else if (call.type === "attachcall") {
            attachCount++;
            if (attachCount > 4) {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: "attachcall limit exceeded (max 4 per execute)" });
              return;
            }
            const b64 = call.base64 ?? "";
            let byteLen = 0;
            try {
              byteLen = Buffer.byteLength(b64, "utf8");
            } catch {
              byteLen = b64.length;
            }
            if (byteLen > 2 * 1024 * 1024) {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: "attachcall base64 exceeds 2 MiB limit" });
              return;
            }
            const h = this.pool.store.store("image", call.mimeType ?? "application/octet-stream", b64);
            post({ type: "toolresult", id: execId, reqId: call.reqId, ok: true, value: h });
          }
        } catch (e) {
          post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      })();
    };

    let timer: ReturnType<typeof setTimeout> | null = null;
    let suspendRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      // Hard abort: cancel this exec's in-flight durable calls too, then
      // reject so the catch below terminates + replaces the worker.
      if (!settled) this.abortOwnedDurable(execId);
      entry.reject?.(new Error("Execute aborted"));
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    // Mid-await suspend: ask the worker to snapshot its run. Retried briefly
    // when the worker reports a non-suspendable moment (e.g. a local attach).
    let suspendAttempts = 0;
    const requestSuspend = () => {
      if (settled) return;
      suspendAttempts++;
      try {
        entry.worker.postMessage({ type: "suspend", id: execId });
      } catch { /* worker gone: the run settles on its own */ }
    };
    entry.suspendHandler = (msg) => {
      if (settled) return;
      if (msg.type === "suspended") {
        entry.resolve?.(msg);
        return;
      }
      // suspend_error: the run is still going; retry briefly.
      if (suspendAttempts < 20) {
        if (suspendRetryTimer) clearTimeout(suspendRetryTimer);
        suspendRetryTimer = setTimeout(requestSuspend, 50);
        suspendRetryTimer.unref?.();
      }
    };
    if (params.suspendSignal?.aborted) {
      // Fire after exec posts (the worker ignores unknown ids).
      queueMicrotask(requestSuspend);
    } else {
      params.suspendSignal?.addEventListener("abort", requestSuspend, { once: true });
    }

    try {
      // Catalog versioning: only clone the server/tool list over postMessage
      // when it actually changed for THIS worker (per-worker hash). Snapshot
      // resumes always resend: the restoring worker may differ from the one
      // that suspended, and the hosts hash must match the snapshot.
      const catalogHash = stableStringify(workerServers);
      const serversForWorker = !resumeSnapshot && catalogHash === entry.catalogHash ? undefined : workerServers;
      if (serversForWorker) entry.catalogHash = catalogHash;
      entry.worker.postMessage({
        type: "exec",
        id: execId,
        code: compiled.code,
        servers: serversForWorker,
        catalogHash,
        timeoutMs,
        ...(resumeSnapshot ? { resumeBytes: resumeSnapshot } : {}),
      });
      const timeoutP = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (settled) return;
          aborted = true;
          // Hard terminate fallback: kills ReDoS / runaway loops. Abort this
          // exec's in-flight durable calls too.
          this.abortOwnedDurable(execId);
          this.replace(entry);
          reject(new Error(`Execute timed out after ${timeoutMs}ms`));
        }, timeoutMs + 250);
        timer.unref?.();
      });
      const result = await Promise.race([done, timeoutP]);
      if (timer) clearTimeout(timer);
      if (result.type === "suspended") {
        // Mid-await suspend: save the snapshot, release the worker cleanly
        // back to the pool WITHOUT terminating it and WITHOUT cancelling
        // in-flight durable calls (the resumed run re-attaches to them).
        const snap = result.snapshot instanceof Uint8Array ? result.snapshot : new Uint8Array(result.snapshot);
        const cpId = this.saveCheckpoint(this.snapshotQueues(priorQueues, completed), params.sessionId ?? undefined, new Uint8Array(snap), workerServers);
        settled = true;
        this.release(entry);
        return {
          value: undefined,
          logs: result.logs ?? [],
          checkpoint: cpId,
          trace,
          parallelizedCount: compiled.parallelizedCount,
          replayedCount,
          suspended: true,
          snapshotBytes: snap.byteLength,
        };
      }
      if (!result.ok) {
        const msg = result.error?.message ?? "execution failed";
        const err = enrichTypeError(new Error(msg), workerServers, recentShapes);
        (err as unknown as Record<string, unknown>)["kind"] = result.error?.kind;
        (err as unknown as Record<string, unknown>)["logs"] = result.logs ?? [];
        const cpId = this.saveCheckpoint(this.snapshotQueues(priorQueues, completed), params.sessionId ?? undefined);
        (err as unknown as Record<string, unknown>)["checkpoint"] = cpId;
        // Errored workers are replaced, never reused with dangling RPC state.
        settled = true;
        this.replace(entry);
        throw err;
      }
      settled = true;
      this.release(entry);
      const cpId = this.saveCheckpoint(this.snapshotQueues(priorQueues, completed), params.sessionId ?? undefined);
      void collectArtifactHandles(result.value);
      return {
        value: result.value,
        logs: result.logs ?? [],
        checkpoint: cpId,
        trace,
        parallelizedCount: compiled.parallelizedCount,
        replayedCount,
      };
    } catch (e) {
      if (timer) clearTimeout(timer);
      if (!settled && this.workers.includes(entry)) {
        // Abort/timeout/acquire failure: terminate + replace so no dangling
        // exec can interleave with the next one on this slot. The timeout
        // timer already replaced; includes() guards against double-replace
        // (which would leak an untracked worker).
        try {
          this.replace(entry);
        } catch { /* ignore */ }
      }
      throw e;
    } finally {
      if (suspendRetryTimer) clearTimeout(suspendRetryTimer);
      params.signal?.removeEventListener("abort", onAbort);
      params.suspendSignal?.removeEventListener("abort", requestSuspend);
    }
  }

  /**
   * Resume a checkpoint created by a mid-await suspend. The worker resumes
   * the saved snapshot instead of re-running from line 1, so pre-await
   * lines never re-execute and mutating calls run exactly once.
   */
  async resume(checkpoint: string, opts: { timeoutMs?: number; signal?: AbortSignal; suspendSignal?: AbortSignal; sessionId?: string | null } = {}): Promise<ExecuteResult> {
    const cp = this.checkpoints.get(checkpoint);
    if (!cp || cp.expires < Date.now()) {
      if (cp) this.checkpoints.delete(checkpoint);
      throw new Error(`Unknown or expired checkpoint: ${checkpoint}`);
    }
    if (!cp.snapshot) {
      throw new Error(`Checkpoint ${checkpoint} is not suspended (no snapshot to resume)`);
    }
    return this.execute({
      code: "",
      checkpoint,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      suspendSignal: opts.suspendSignal,
      sessionId: opts.sessionId ?? null,
    });
  }

  /** Abort + drop every in-flight durable call owned by an exec. */
  private abortOwnedDurable(execId: string): void {
    for (const [ticket, d] of [...this.durableCalls]) {
      if (d.ownerExecId === execId) {
        try {
          d.controller.abort();
        } catch { /* ignore */ }
        this.durableCalls.delete(ticket);
      }
    }
  }

  /** Merge leftover prior queues + this run's completions into a new checkpoint. */
  private snapshotQueues(priorQueues: Map<string, unknown[]>, completed: Map<string, unknown[]>): Map<string, unknown[]> {
    const out = new Map<string, unknown[]>();
    for (const [k, v] of priorQueues) {
      if (v.length > 0) out.set(k, [...v]);
    }
    for (const [k, v] of completed) {
      const arr = out.get(k);
      if (arr) arr.push(...v);
      else out.set(k, [...v]);
    }
    return out;
  }

  private saveCheckpoint(entries: Map<string, unknown[]>, sessionId?: string, snapshot?: Uint8Array, servers?: WorkerServers): string {
    this.pruneCheckpoints();
    const id = `cp_${Date.now().toString(36)}_${randomBytes(8).toString("hex")}`;
    this.checkpoints.set(id, {
      entries: new Map(entries),
      expires: Date.now() + this.checkpointTtl,
      sessionId,
      ...(snapshot ? { snapshot, suspended: true as const } : {}),
      ...(servers ? { servers: cloneWorkerServers(servers) } : {}),
    });
    return id;
  }

  private pruneCheckpoints(): void {
    const now = Date.now();
    for (const [k, v] of [...this.checkpoints]) {
      if (v.expires < now) this.checkpoints.delete(k);
    }
    while (this.checkpoints.size > 32) {
      const first = this.checkpoints.keys().next().value;
      if (first) this.checkpoints.delete(first);
      else break;
    }
    // Expire abandoned durable calls (aborted runs nobody resumed).
    for (const [t, d] of [...this.durableCalls]) {
      if (d.expires < now) {
        try {
          d.controller.abort();
        } catch { /* ignore */ }
        this.durableCalls.delete(t);
      }
    }
  }

  async close(): Promise<void> {
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    for (const [, d] of [...this.durableCalls]) {
      try {
        d.controller.abort();
      } catch { /* ignore */ }
    }
    this.durableCalls.clear();
    for (const e of this.workers) {
      try {
        e.worker.terminate();
      } catch { /* ignore */ }
    }
    this.workers = [];
  }
}

function enrichTypeError(err: Error, servers: Record<string, { tools: unknown[] }>, recentShapes: string[] = []): Error {
  if (/is not defined|undefined|not a function|TypeError|cannot read|Cannot/i.test(err.message)) {
    const names = Object.keys(servers);
    err.message += `\nHint: available globals are "mcp" and "console". Servers: ${names.join(", ") || "(none)"}. Use mcp.<server>.<tool>(args), mcp.list(), mcp.schema(server, tool).`;
    if (recentShapes.length > 0) {
      err.message += `\nRecent tool outputs:\n${recentShapes.map((s) => `  - ${s}`).join("\n")}`;
    }
  } else if (recentShapes.length > 0) {
    // Even for non-TypeErrors, surface recent shapes when present (cheap, high-signal).
    err.message += `\nRecent tool outputs:\n${recentShapes.map((s) => `  - ${s}`).join("\n")}`;
  }
  return err;
}
