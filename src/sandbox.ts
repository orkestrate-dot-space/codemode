// src/sandbox.ts — WorkerPoolSandbox: pre-warmed workers, timeouts,
// checkpoint replay, trace, TypeError hints.
import { randomBytes } from "node:crypto";
import type { McpPool } from "./client.ts";
import { compileScript, PreflightError, type CatalogMap } from "./compiler.ts";
import { getDefaultCache, inferStructuralType, renderStructuralTypeToTs } from "./cache.ts";
import { collectArtifactHandles } from "./artifacts.ts";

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
};

type WorkerEntry = {
  worker: Worker;
  busy: boolean;
  execId: string | null;
  resolve: ((v: WorkerResultMsg) => void) | null;
  reject: ((e: Error) => void) | null;
  toolHandler: ((call: ToolCallMsg) => void) | null;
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

type ToolCallMsg = {
  type: "toolcall" | "listcall" | "schemacall" | "attachcall" | "refreshcall";
  id: string;
  reqId: string;
  server?: string;
  tool?: string;
  args?: unknown;
  raw?: boolean;
  base64?: string;
  mimeType?: string;
};

type CheckpointData = {
  entries: Map<string, unknown[]>;
  expires: number;
  sessionId?: string;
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

export class WorkerPoolSandbox implements SandboxEngine {
  private pool: McpPool;
  private defaultTimeout: number;
  private maxWorkers: number;
  private checkpointTtl: number;
  private idleReapMs: number;
  private maxToolCalls: number;
  private maxCodeBytes: number;
  private workers: WorkerEntry[] = [];
  private checkpoints = new Map<string, CheckpointData>();
  private waiters: Array<() => void> = [];
  private warming: Promise<void> | null = null;
  private reaper: ReturnType<typeof setInterval> | null = null;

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
    const entry: WorkerEntry = { worker, busy: false, execId: null, resolve: null, reject: null, toolHandler: null, catalogHash: null };
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as WorkerResultMsg | ToolCallMsg | { type: string; id: string };
      if (!msg || typeof msg !== "object") return;
      if (entry.execId && (msg as { id: string }).id !== entry.execId) return;
      if (msg.type === "result") {
        entry.resolve?.(msg as WorkerResultMsg);
        return;
      }
      if (msg.type === "toolcall" || msg.type === "listcall" || msg.type === "schemacall" || msg.type === "attachcall" || msg.type === "refreshcall") {
        entry.toolHandler?.(msg as ToolCallMsg);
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

  async execute(params: { code: string; timeoutMs?: number; checkpoint?: string; signal?: AbortSignal; sessionId?: string | null }): Promise<ExecuteResult> {
    await this.ready();
    const timeoutMs = params.timeoutMs ?? this.defaultTimeout;
    if (params.signal?.aborted) throw new Error("Execute aborted");
    if (Buffer.byteLength(params.code ?? "", "utf8") > this.maxCodeBytes) {
      throw new Error(`Code exceeds maxCodeBytes (${this.maxCodeBytes} bytes)`);
    }

    // Build catalog (tools + readOnly + observed). Lazy: hydrate from cache only,
    // unprobed servers ride along as probed:false and never block pre-flight.
    const toolLists = await this.pool.listTools(undefined, { sessionId: params.sessionId });
    const probed = this.pool.probedSnapshot();
    const catalog: CatalogMap = {};
    const workerServers: Record<string, { tools: { name: string; readOnlyHint?: boolean }[]; probed?: boolean }> = {};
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
    for (const srv of this.pool.serverNames()) {
      if (!(srv in catalog)) {
        catalog[srv] = { tools: {}, probed: false };
        workerServers[srv] = { tools: [], probed: false };
      }
    }

    // Compile: pre-flight + parallel rewrite (throws PreflightError before line 1).
    let compiled: { code: string; referencedServers: string[]; parallelizedCount: number };
    try {
      compiled = compileScript(params.code, catalog);
    } catch (e) {
      if (e instanceof PreflightError) throw e;
      throw e;
    }

    // Eager prewarm with dedup in-flight connects (non-blocking: a warm
    // line-1 tool call runs immediately while a cold line-2 server boots).
    void this.pool.prewarm(compiled.referencedServers).catch(() => {});

    // Checkpoint state. Per-key FIFO queues: a retry replays the values its
    // prior execution completed, in order. Values produced by THIS run are
    // never reused in-run (identical repeated calls must all execute).
    // Checkpoint lookup scoped by sessionId when provided.
    const lookupCheckpoint = (id: string | undefined): CheckpointData | undefined => {
      if (!id) return undefined;
      const direct = this.checkpoints.get(id);
      if (direct) {
        if (params.sessionId && direct.sessionId && direct.sessionId !== params.sessionId) return undefined;
        return direct;
      }
      return undefined;
    };
    const prior = lookupCheckpoint(params.checkpoint);
    const validPrior = prior && prior.expires > Date.now() ? prior : undefined;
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

    const done = new Promise<WorkerResultMsg>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });

    entry.toolHandler = (call: ToolCallMsg) => {
      void (async () => {
        const w = entry.worker;
        const post = (m: unknown) => w.postMessage(m);
        try {
          if (call.type === "toolcall") {
            toolCallCount++;
            if (toolCallCount > this.maxToolCalls) {
              post({ type: "toolresult", id: execId, reqId: call.reqId, ok: false, error: `maxToolCalls exceeded (${this.maxToolCalls} per execute)` });
              return;
            }
            const key = checkpointKey(call.server!, call.tool!, call.args);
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
            const value = await this.pool.callTool(call.server!, call.tool!, call.args, { signal: params.signal, raw: call.raw, sessionId: params.sessionId });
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
          } else if (call.type === "listcall") {
            const lists = await this.pool.listTools(call.server, { sessionId: params.sessionId });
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
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      entry.reject?.(new Error("Execute aborted"));
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      // Catalog versioning: only clone the server/tool list over postMessage
      // when it actually changed for THIS worker (per-worker hash).
      const catalogHash = stableStringify(workerServers);
      const serversForWorker = catalogHash === entry.catalogHash ? undefined : workerServers;
      if (serversForWorker) entry.catalogHash = catalogHash;
      entry.worker.postMessage({ type: "exec", id: execId, code: compiled.code, servers: serversForWorker, catalogHash, timeoutMs });
      const timeoutP = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          aborted = true;
          // Hard terminate fallback: kills ReDoS / runaway loops.
          this.replace(entry);
          reject(new Error(`Execute timed out after ${timeoutMs}ms`));
        }, timeoutMs + 250);
        timer.unref?.();
      });
      const result = await Promise.race([done, timeoutP]);
      if (timer) clearTimeout(timer);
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
      params.signal?.removeEventListener("abort", onAbort);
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

  private saveCheckpoint(entries: Map<string, unknown[]>, sessionId?: string): string {
    this.pruneCheckpoints();
    const id = `cp_${Date.now().toString(36)}_${randomBytes(8).toString("hex")}`;
    this.checkpoints.set(id, { entries: new Map(entries), expires: Date.now() + this.checkpointTtl, sessionId });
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
  }

  async close(): Promise<void> {
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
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
