// src/client.ts — zero-dep downstream MCP JSON-RPC 2.0 client pool.
import { ArtifactStore, type ArtifactHandle } from "./artifacts.ts";
import { getDefaultCache, hashServerConfig } from "./cache.ts";
import {
  depthEnvForChild,
  depthHeadersForChild,
  isRecursionRefused,
  resolveEnvPlaceholders,
  type ServerConfig,
  type ServerMap,
} from "./config.ts";
import { canonicalResource, getAccessToken, getStoredToken, parseWwwAuthenticate, refreshAccessToken, stepUpMessage } from "./oauth.ts";

export const MCP_PROTOCOL_VERSION = "2025-11-25";
export const MCP_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"];

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: Record<string, unknown> }
  | Record<string, unknown>;

export type ToolDef = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
};

export type UnwrappedResult = {
  value: unknown;
  raw: unknown;
  isError?: boolean;
};

let reqCounter = 0;
function nextId(): string {
  return `cm_${Date.now().toString(36)}_${(++reqCounter).toString(36)}`;
}

// ---------------------------------------------------------------------------
// Unwrap: structuredContent ?? tryJsonParse(concatText) ?? text; binary -> handles
// ---------------------------------------------------------------------------

export function tryJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim();
  if (!t) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    return { ok: false };
  }
}

function isBinaryBlock(b: McpContentBlock): boolean {
  const t = (b as Record<string, unknown>)["type"];
  return t === "image" || t === "audio" || ((b as Record<string, unknown>)["type"] === "resource" && !!(b as Record<string, unknown>)["resource"]);
}

export function unwrapToolResult(result: Record<string, unknown>, artifacts: ArtifactStore): unknown {
  if (result["structuredContent"] !== undefined) {
    return replaceBinary(result["structuredContent"], artifacts);
  }
  const content = result["content"];
  if (Array.isArray(content)) {
    const texts: string[] = [];
    let hasBinary = false;
    for (const b of content as McpContentBlock[]) {
      if (b && typeof b === "object" && (b as Record<string, unknown>)["type"] === "text") {
        texts.push(String((b as { text: string }).text ?? ""));
      } else if (isBinaryBlock(b)) {
        hasBinary = true;
      }
    }
    const joined = texts.join("\n").trim();
    // If binary present, return { text?, $artifacts } shape? Spec: sandbox gets
    // tiny handles. Represent as text + handles array.
    const parsed = tryJsonParse(joined);
    if (hasBinary) {
      const handles: ArtifactHandle[] = [];
      for (const b of content as McpContentBlock[]) {
        if (isBinaryBlock(b)) {
          const bb = b as Record<string, unknown>;
          if (bb["type"] === "image" || bb["type"] === "audio") {
            const h = artifacts.store(
              bb["type"] as "image" | "audio",
              String(bb["mimeType"] ?? "application/octet-stream"),
              String(bb["data"] ?? ""),
            );
            handles.push(h);
          } else if (bb["type"] === "resource") {
            const res = (bb["resource"] ?? {}) as Record<string, unknown>;
            const blob = String(res["blob"] ?? res["text"] ?? "");
            const h = artifacts.store("resource", String(res["mimeType"] ?? "application/octet-stream"), blob);
            handles.push(h);
          }
        }
      }
      if (parsed.ok) {
        const v = parsed.value;
        if (v && typeof v === "object" && !Array.isArray(v)) {
          return { ...(v as Record<string, unknown>), $artifacts: handles };
        }
        if (joined) return { value: v, $artifacts: handles };
        return { $artifacts: handles };
      }
      if (joined) return { text: joined, $artifacts: handles };
      if (handles.length === 1) return handles[0];
      return { $artifacts: handles };
    }
    if (parsed.ok) return replaceBinary(parsed.value, artifacts);
    return joined;
  }
  return replaceBinary(result["structuredContent"] ?? result, artifacts);
}

function replaceBinary(value: unknown, artifacts: ArtifactStore): unknown {
  if (Array.isArray(value)) return value.map((v) => replaceBinary(v, artifacts));
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if ((o["type"] === "image" || o["type"] === "audio") && typeof o["data"] === "string") {
      return artifacts.store(o["type"] as "image" | "audio", String(o["mimeType"] ?? "application/octet-stream"), o["data"] as string);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) out[k] = replaceBinary(v, artifacts);
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

type PendingReq = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  signal?: AbortSignal | null;
  onAbort?: () => void;
};

abstract class McpConnection {
  serverName: string;
  rawConfig: ServerConfig;
  resolvedConfig: ServerConfig;
  tools: ToolDef[] | null = null;
  sessionId: string | null = null;
  connecting: Promise<void> | null = null;
  lastUsed = Date.now();
  protected pending = new Map<string, PendingReq>();
  protected nextReq = 1;

  constructor(serverName: string, rawConfig: ServerConfig, resolved: ServerConfig) {
    this.serverName = serverName;
    this.rawConfig = rawConfig;
    this.resolvedConfig = resolved;
  }

  abstract connect(signal?: AbortSignal): Promise<void>;
  abstract sendRequest(method: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
  abstract close(): Promise<void>;

  protected takePending(id: string): PendingReq | undefined {
    const p = this.pending.get(id);
    if (p) this.pending.delete(id);
    return p;
  }

  protected failAll(err: Error): void {
    for (const [, p] of [...this.pending]) {
      p.reject(err);
    }
    this.pending.clear();
  }
}

class StdioConnection extends McpConnection {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private buf = "";
  private stderrBuf: string[] = [];
  private initialized = false;

  async connect(_signal?: AbortSignal): Promise<void> {
    if (this.initialized) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private doConnect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cfg = this.resolvedConfig;
      if (cfg.kind !== "stdio") {
        reject(new Error(`Server ${this.serverName}: not a stdio config`));
        return;
      }
      const depthEnv = (() => {
        try {
          const { ORKESTRATE_CODEMODE_DEPTH } = process.env as Record<string, string>;
          const d = ORKESTRATE_CODEMODE_DEPTH ? Number.parseInt(ORKESTRATE_CODEMODE_DEPTH, 10) : 0;
          return { ORKESTRATE_CODEMODE_DEPTH: String((Number.isFinite(d) ? d : 0) + 1) };
        } catch {
          return { ORKESTRATE_CODEMODE_DEPTH: "1" };
        }
      })();
      let proc: ReturnType<typeof Bun.spawn>;
      try {
        proc = Bun.spawn([cfg.command, ...(cfg.args ?? [])], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, ...(cfg.env ?? {}), ...depthEnv } as Record<string, string>,
          cwd: cfg.cwd,
        });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      this.proc = proc;
      // Fail fast: if the child exits before initialize completes, reject
      // pending requests instead of hanging forever (ENOENT / crash).
      void proc.exited.then((code: unknown) => {
        if (!this.initialized) {
          const tail = this.stderrBuf.join("").slice(-500).trim();
          this.failAll(new Error(`Server ${this.serverName}: stdio process exited fast (code ${String(code)})${tail ? `: ${tail}` : ""}`));
        }
      }).catch(() => {});
      // stderr ring buffer.
      (async () => {
        try {
          const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
          const dec = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            this.stderrBuf.push(dec.decode(value, { stream: true }));
            if (this.stderrBuf.length > 50) this.stderrBuf.splice(0, this.stderrBuf.length - 50);
          }
        } catch { /* ignore */ }
      })();
      // stdout line-delimited JSON-RPC reader.
      (async () => {
        try {
          const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
          const dec = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            this.buf += dec.decode(value, { stream: true });
            let idx: number;
            while ((idx = this.buf.indexOf("\n")) >= 0) {
              const line = this.buf.slice(0, idx).trim();
              this.buf = this.buf.slice(idx + 1);
              if (!line) continue;
              this.onLine(line);
            }
          }
          const rest = this.buf.trim();
          if (rest) this.onLine(rest);
        } catch (e) {
          this.failAll(e instanceof Error ? e : new Error(String(e)));
        }
      })();
      // initialize handshake.
      this.rawRequest("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "codemode", version: "0.1.0" },
      }).then(
        () => {
          this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
          this.initialized = true;
          resolve();
        },
        (e) => {
          this.close().catch(() => {});
          reject(e);
        },
      );
    });
  }

  private write(msg: unknown): void {
    const p = this.proc;
    if (!p) throw new Error("stdio not connected");
    const writer = (p.stdin as unknown as { write: (s: string) => void });
    if (typeof writer.write === "function") {
      writer.write(JSON.stringify(msg) + "\n");
      return;
    }
    // FileSink fallback.
    const sink = p.stdin as unknown as { write: (c: Uint8Array) => number };
    sink.write(new TextEncoder().encode(JSON.stringify(msg) + "\n"));
  }

  private rawRequest(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const id = String(this.nextReq++);
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        try {
          this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
        } catch { /* ignore */ }
        reject(new Error(`Request ${method} cancelled`));
      };
      if (signal?.aborted) {
        reject(new Error(`Request ${method} cancelled`));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, signal, onAbort });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
      // Per-request timeout handled by caller.
    });
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.takePending(String(msg.id));
      if (!p) return;
      p.signal?.removeEventListener("abort", p.onAbort!);
      if (msg.error !== undefined) {
        p.reject(new Error(`MCP error: ${JSON.stringify(msg.error).slice(0, 500)}`));
      } else {
        p.resolve(msg.result);
      }
    }
    // notifications from server are ignored.
  }

  async sendRequest(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    await this.connect(signal);
    this.lastUsed = Date.now();
    return this.rawRequest(method, params, signal);
  }

  async close(): Promise<void> {
    this.failAll(new Error("connection closed"));
    const p = this.proc;
    this.proc = null;
    this.initialized = false;
    if (!p) return;
    try {
      p.kill("SIGTERM");
    } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      let done = false;
      const t = setTimeout(() => {
        if (!done) {
          try {
            p.kill("SIGKILL");
          } catch { /* ignore */ }
        }
        done = true;
        resolve();
      }, 500);
      (async () => {
        try {
          await p.exited;
        } catch { /* ignore */ }
        if (!done) {
          done = true;
          clearTimeout(t);
          resolve();
        }
      })();
    });
  }
}

class HttpConnection extends McpConnection {
  private endpoint: string;
  private headers: Record<string, string>;

  constructor(serverName: string, raw: ServerConfig, resolved: ServerConfig) {
    super(serverName, raw, resolved);
    const r = resolved as { url: string; headers?: Record<string, string> };
    this.endpoint = r.url;
    this.headers = { ...(r.headers ?? {}) };
  }

  async connect(_signal?: AbortSignal): Promise<void> {
    if (this.tools) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async doConnect(): Promise<void> {
    await this.sendRequest("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "codemode", version: "0.1.0" },
    });
    // notifications/initialized is a notification; best-effort POST.
    try {
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, null, true);
    } catch { /* ignore */ }
  }

  private hasExplicitAuthHeader(): boolean {
    return Object.keys(this.headers).some((k) => k.toLowerCase() === "authorization");
  }

  private async oauthToken(): Promise<string | null> {
    try {
      const raw = this.rawConfig as unknown as Record<string, unknown>;
      if (raw["oauth"] === false) return null;
      if (this.hasExplicitAuthHeader()) return null;
      return await getAccessToken(this.endpoint);
    } catch {
      return null;
    }
  }

  private async post(body: unknown, signal?: AbortSignal | null, _isNotification = false, _retried = false): Promise<{ json: unknown; sseFallback?: unknown }> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.headers,
    };
    headers["mcp-protocol-version"] = MCP_PROTOCOL_VERSION;
    // propagate depth header.
    try {
      const d = process.env["ORKESTRATE_CODEMODE_DEPTH"] ?? "0";
      headers["x-orkestrate-codemode-depth"] = String((Number.parseInt(d, 10) || 0) + 1);
    } catch { /* ignore */ }
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    const tok = await this.oauthToken();
    if (tok && !headers["authorization"] && !headers["Authorization"]) {
      headers["authorization"] = `Bearer ${tok}`;
    }
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: signal ?? undefined,
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      const www = res.headers.get("www-authenticate");
      const chal = parseWwwAuthenticate(www);
      if (res.status === 403 && chal?.error === "insufficient_scope") {
        throw new Error(stepUpMessage(this.endpoint, chal.scope));
      }
      // Retry once with a refreshed token on 401 (only if we actually sent/had an OAuth token).
      if (res.status === 401 && !_retried && !this.hasExplicitAuthHeader() && tok) {
        try {
          const refreshed = await refreshAccessToken(this.endpoint);
          if (refreshed?.accessToken) {
            return this.post(body, signal, _isNotification, true);
          }
        } catch { /* fall through */ }
      }
      throw new Error(`HTTP ${res.status} (OAuth / auth required)${www ? ` WWW-Authenticate: ${www}` : ""}: ${text.slice(0, 500)}`);
    }
    if (!res.ok) throw new Error(`HTTP MCP ${res.status}: ${text.slice(0, 500)}`);
    if (ct.includes("text/event-stream")) {
      return { json: parseSseResponse(text) };
    }
    if (ct.includes("application/json") || text.trim().startsWith("{")) {
      try {
        return { json: JSON.parse(text) };
      } catch {
        return { json: parseSseResponse(text) };
      }
    }
    // Legacy SSE fallback: try SSE parse regardless.
    try {
      return { json: parseSseResponse(text) };
    } catch {
      return { json: JSON.parse(text) };
    }
  }

  async sendRequest(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    this.lastUsed = Date.now();
    const id = nextId();
    const { json } = await this.post({ jsonrpc: "2.0", id, method, params }, signal);
    const msg = json as Record<string, unknown>;
    // SSE-parsed responses come back as the result payload directly or envelope.
    if (msg && typeof msg === "object" && "jsonrpc" in msg) {
      const m = msg as { result?: unknown; error?: unknown };
      if (m.error !== undefined) throw new Error(`MCP error: ${JSON.stringify(m.error).slice(0, 500)}`);
      return m.result;
    }
    // Direct result (SSE data: frame already unwrapped).
    if (msg && typeof msg === "object" && ("result" in msg || "error" in msg)) {
      const m = msg as { result?: unknown; error?: unknown };
      if (m.error !== undefined) throw new Error(`MCP error: ${JSON.stringify(m.error).slice(0, 500)}`);
      return m.result;
    }
    return msg;
  }

  async close(): Promise<void> {
    this.failAll(new Error("connection closed"));
    this.tools = null;
    this.sessionId = null;
  }
}

function parseSseResponse(text: string): unknown {
  // Frames: "event: message\ndata: {...}\n\n". Collect data: payloads; return
  // the JSON-RPC envelope of the last message event, or its result.
  const blocks = text.split(/\r?\n\r?\n/);
  let last: unknown = null;
  for (const b of blocks) {
    const lines = b.split(/\r?\n/);
    let data = "";
    for (const l of lines) {
      if (l.startsWith("data:")) data += l.slice(5).trim();
    }
    if (!data) continue;
    try {
      last = JSON.parse(data);
    } catch {
      last = data;
    }
  }
  if (last === null) throw new Error("Empty SSE response");
  return last;
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

export type PoolOptions = {
  idleMs?: number;
  artifacts?: ArtifactStore;
  env?: NodeJS.ProcessEnv;
  sessionId?: string;
};

export class McpPool {
  private servers: ServerMap;
  private conns = new Map<string, McpConnection>();
  private artifacts: ArtifactStore;
  private env: NodeJS.ProcessEnv;
  private idleMs: number;
  private reaper: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  /** In-memory tool-list cache: survives connection reaps; invalidated on
   * server-list change, explicit sync/close, or fresh fetch. */
  private toolListCache = new Map<string, ToolDef[]>();
  private serverErrors = new Map<string, string>();
  private negativeAt = new Map<string, number>();
  private static readonly NEGATIVE_TTL_MS = 60_000;
  /** Probed vs unprobed servers. Hydrated from disk cache; unprobed servers
   * never spawn until explicitly probed or lazily called. */
  private probedServers = new Set<string>();
  private defaultSessionId: string | null;

  constructor(servers: ServerMap, opts: PoolOptions = {}) {
    this.servers = { ...servers };
    this.artifacts = opts.artifacts ?? new ArtifactStore();
    this.env = opts.env ?? process.env;
    this.idleMs = opts.idleMs ?? 60_000;
    this.defaultSessionId = opts.sessionId ?? null;
    // Hydrate probed set from disk cache (zero spawns).
    try {
      for (const n of Object.keys(this.servers)) {
        const hit = getDefaultCache().getServerTools(n, hashServerConfig(this.servers[n] ?? null));
        if (hit && Array.isArray(hit)) {
          this.toolListCache.set(n, hit as unknown as ToolDef[]);
          this.probedServers.add(n);
        }
      }
    } catch { /* ignore */ }
    if (this.idleMs > 0) {
      this.reaper = setInterval(() => void this.reap(), Math.min(this.idleMs, 30_000));
      this.reaper.unref?.();
    }
  }

  isProbed(name: string): boolean {
    if (this.probedServers.has(name)) return true;
    if (this.toolListCache.has(name)) return true;
    return false;
  }

  private passesFilter(name: string, tool: string): boolean {
    const raw = this.servers[name];
    if (!raw) return false;
    if (raw.allowTools && raw.allowTools.length > 0 && !raw.allowTools.includes(tool)) return false;
    if (raw.denyTools?.includes(tool)) return false;
    return true;
  }

  private filterTools(name: string, tools: ToolDef[]): ToolDef[] {
    const raw = this.servers[name];
    if (!raw) return [];
    if ((!raw.allowTools || raw.allowTools.length === 0) && (!raw.denyTools || raw.denyTools.length === 0)) return tools;
    return tools.filter((t) => this.passesFilter(name, t.name));
  }

  probedSnapshot(): Set<string> {
    return new Set(this.probedServers);
  }

  get store(): ArtifactStore {
    return this.artifacts;
  }

  getServerErrors(): Record<string, string> {
    return Object.fromEntries(this.serverErrors);
  }

  private configHashFor(name: string): string {
    try {
      return hashServerConfig(this.servers[name] ?? null);
    } catch {
      return "";
    }
  }

  private isNegativeFresh(name: string): boolean {
    const at = this.negativeAt.get(name);
    if (!at) return false;
    if (Date.now() - at >= McpPool.NEGATIVE_TTL_MS) {
      this.negativeAt.delete(name);
      return false;
    }
    return true;
  }

  updateServers(servers: ServerMap): void {
    // Diff by hashServerConfig so unchanged servers stay hot & connected.
    const next = { ...servers };
    for (const [key, conn] of [...this.conns.entries()]) {
      const base = key.includes("::") ? key.split("::")[0]! : key;
      const prevRaw = this.servers[base];
      const nextRaw = next[base];
      if (!nextRaw) {
        void conn.close().catch(() => {});
        this.conns.delete(key);
        continue;
      }
      if (prevRaw) {
        try {
          if (hashServerConfig(prevRaw) === hashServerConfig(nextRaw)) continue;
        } catch { /* fall through to reset */ }
      }
      // Modified: close & clear caches.
      void conn.close().catch(() => {});
      this.conns.delete(key);
    }
    for (const name of [...this.toolListCache.keys()]) {
      if (!next[name]) {
        this.toolListCache.delete(name);
        this.negativeAt.delete(name);
        this.serverErrors.delete(name);
        this.probedServers.delete(name);
      } else {
        const prevRaw = this.servers[name];
        try {
          if (prevRaw && hashServerConfig(prevRaw) !== hashServerConfig(next[name])) {
            this.toolListCache.delete(name);
            this.negativeAt.delete(name);
            this.serverErrors.delete(name);
            this.probedServers.delete(name);
          }
        } catch {
          this.toolListCache.delete(name);
          this.probedServers.delete(name);
        }
      }
    }
    this.servers = next;
    // New servers appear immediately as unprobed (hydrate from disk if available).
    try {
      for (const n of Object.keys(this.servers)) {
        if (!this.probedServers.has(n) && !this.toolListCache.has(n)) {
          const hit = getDefaultCache().getServerTools(n, hashServerConfig(this.servers[n] ?? null));
          if (hit && Array.isArray(hit)) {
            this.toolListCache.set(n, hit as unknown as ToolDef[]);
            this.probedServers.add(n);
          }
        }
      }
    } catch { /* ignore */ }
  }

  serverNames(): string[] {
    return Object.keys(this.servers).filter((n) => this.servers[n]?.enabled !== false);
  }

  rawConfigOf(name: string): ServerConfig | null {
    return this.servers[name] ?? null;
  }

  /** True when any live connection for `name` carries a server-advertised session binding. */
  isSessionBound(name: string): boolean {
    for (const [key, conn] of this.conns) {
      const base = key.includes("::") ? key.split("::")[0]! : key;
      if (base !== name) continue;
      if (conn.sessionId) return true;
    }
    return false;
  }

  /** Best-effort teardown of every connection for one server (config kept). */
  async closeServer(name: string): Promise<void> {
    const doomed: string[] = [];
    for (const key of this.conns.keys()) {
      const base = key.includes("::") ? key.split("::")[0]! : key;
      if (base === name) doomed.push(key);
    }
    await Promise.all(
      doomed.map(async (key) => {
        const c = this.conns.get(key);
        this.conns.delete(key);
        if (c) await c.close().catch(() => {});
      }),
    );
  }

  private connKey(name: string, sessionId?: string | null): string {
    const raw = this.servers[name];
    const sid = sessionId ?? this.defaultSessionId;
    if (raw?.isolation === "per-session" && sid) return `${name}::${sid}`;
    return name;
  }

  private resolvedOf(name: string): ServerConfig {
    const raw = this.servers[name];
    if (!raw) throw new Error(`Unknown MCP server "${name}"`);
    return resolveEnvPlaceholders(raw, this.env) as ServerConfig;
  }

  private connFor(name: string, sessionId?: string | null): McpConnection {
    const raw = this.servers[name];
    if (!raw) throw new Error(`Unknown MCP server "${name}"`);
    if (raw.enabled === false) throw new Error(`MCP server "${name}" is disabled`);
    if (isRecursionRefused(this.env)) throw new Error("codemode recursion depth exceeded (>= 2); refusing to wrap codemode");
    const key = this.connKey(name, sessionId);
    const existing = this.conns.get(key);
    if (existing) return existing;
    const resolved = this.resolvedOf(name);
    const c: McpConnection =
      resolved.kind === "stdio"
        ? new StdioConnection(name, raw, resolved)
        : new HttpConnection(name, raw, resolved);
    this.conns.set(key, c);
    return c;
  }

  setSessionId(sid: string | null): void {
    this.defaultSessionId = sid;
  }

  /** Lazy connect with deduplicated in-flight promises. */
  async prewarm(names: string[]): Promise<void> {
    await Promise.all(names.filter((n) => this.servers[n]).map((n) => this.ensureTools(n).catch(() => {})));
  }

  private connLookupForCache(name: string, sessionId?: string | null): McpConnection | undefined {
    return this.conns.get(this.connKey(name, sessionId)) ?? this.conns.get(name);
  }

  private async ensureTools(name: string, opts?: { bypassNegative?: boolean; sessionId?: string | null }): Promise<ToolDef[]> {
    // Fast path: fresh negative cache avoids re-probing broken servers.
    if (!opts?.bypassNegative && this.isNegativeFresh(name)) {
      const cached = this.toolListCache.get(name);
      if (cached) {
        const c = this.connLookupForCache(name, opts?.sessionId);
        if (c) c.lastUsed = Date.now();
        return cached;
      }
    }
    const conn = this.connFor(name, opts?.sessionId);
    if (conn.tools) {
      conn.lastUsed = Date.now();
      this.toolListCache.set(name, conn.tools);
      this.probedServers.add(name);
      return conn.tools;
    }
    const raw = this.servers[name];
    const timeoutMs = raw?.timeoutMs ?? 8000;
    const key = this.connKey(name, opts?.sessionId);
    const work = (async (): Promise<ToolDef[]> => {
      await conn.connect();
      const tools = await this.listToolsPaginated(conn);
      conn.tools = tools;
      conn.lastUsed = Date.now();
      this.toolListCache.set(name, tools);
      this.negativeAt.delete(name);
      this.serverErrors.delete(name);
      this.probedServers.add(name);
      try {
        getDefaultCache().setServerTools(name, this.configHashFor(name), tools as unknown as Array<Record<string, unknown>>);
      } catch { /* cache is best-effort */ }
      return tools;
    })();
    if (!(timeoutMs > 0)) return work;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Server "${name}": connect/discovery timed out after ${timeoutMs}ms`)), timeoutMs);
      });
      return await Promise.race([work, timeout]);
    } catch (e) {
      const errMsg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      this.serverErrors.set(name, errMsg);
      this.toolListCache.set(name, []);
      this.negativeAt.set(name, Date.now());
      // Tear down broken/hung connection so it never leaks a zombie spawn.
      try {
        await this.conns.get(key)?.close().catch(() => {});
      } catch { /* ignore */ }
      this.conns.delete(key);
      // Attach cleanup to the still-running work so unhandled rejections never surface.
      work.catch(() => {}).finally(() => {
        // If work later succeeds (race lost), keep the failure cache; syncAll forces refresh.
      });
      throw e instanceof Error ? e : new Error(String(e));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async listToolsPaginated(conn: McpConnection): Promise<ToolDef[]> {
    const out: ToolDef[] = [];
    let cursor: string | undefined;
    do {
      const params: Record<string, unknown> = {};
      if (cursor) params["cursor"] = cursor;
      const res = (await conn.sendRequest("tools/list", params)) as { tools?: ToolDef[]; nextCursor?: string };
      if (Array.isArray(res?.tools)) out.push(...res.tools);
      cursor = res?.nextCursor;
    } while (cursor);
    return out;
  }

  async listTools(server?: string, opts?: { probe?: boolean; sessionId?: string | null }): Promise<Record<string, ToolDef[]>> {
    // Dead-simple AX: when server is omitted and probe !== true, hydrate ONLY
    // from memory + disk cache (<10ms, ZERO eager spawns of unprobed servers).
    // When server IS specified or probe: true, lazily probe ONLY that server.
    // allowTools / denyTools are enforced here so forbidden tools never appear
    // in execute.description, mcp.list(), or mcp.schema().
    const hydrateFromDisk = (n: string): ToolDef[] | null => {
      try {
        const hit = getDefaultCache().getServerTools(n, this.configHashFor(n));
        if (hit && Array.isArray(hit)) return this.filterTools(n, hit as unknown as ToolDef[]);
      } catch { /* ignore */ }
      return null;
    };
    const touchCache = (n: string, tools: ToolDef[]): void => {
      const filtered = this.filterTools(n, tools);
      this.toolListCache.set(n, filtered);
      this.probedServers.add(n);
      const c = this.connLookupForCache(n, opts?.sessionId);
      if (c) c.lastUsed = Date.now();
    };
    if (server) {
      const hit = this.toolListCache.get(server);
      if (hit && (hit.length > 0 || this.isNegativeFresh(server))) {
        const conn = this.connLookupForCache(server, opts?.sessionId);
        if (conn) conn.lastUsed = Date.now();
        return { [server]: this.filterTools(server, hit) };
      }
      if (hit && hit.length === 0 && !this.isNegativeFresh(server)) {
        this.toolListCache.delete(server);
      }
      const existing = this.connLookupForCache(server, opts?.sessionId);
      if (existing?.tools) {
        existing.lastUsed = Date.now();
        const filtered = this.filterTools(server, existing.tools);
        this.toolListCache.set(server, filtered);
        this.probedServers.add(server);
        return { [server]: filtered };
      }
      const disk = hydrateFromDisk(server);
      if (disk) {
        // Disk hit marks probed WITHOUT spawning.
        // If explicit probe requested, still force a live probe to refresh.
        if (opts?.probe === true) {
          try {
            const tools = await this.ensureTools(server, { bypassNegative: true, sessionId: opts?.sessionId });
            const filtered = this.filterTools(server, tools);
            // Keep memory cache filtered for fast AX.
            this.toolListCache.set(server, filtered);
            return { [server]: filtered };
          } catch (e) {
            touchCache(server, disk);
            return { [server]: this.filterTools(server, disk) };
          }
        }
        touchCache(server, disk);
        return { [server]: this.filterTools(server, disk) };
      }
      try {
        const tools = await this.ensureTools(server, { sessionId: opts?.sessionId });
        const filtered = this.filterTools(server, tools);
        this.toolListCache.set(server, filtered);
        return { [server]: filtered };
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        this.serverErrors.set(server, msg);
        return { [server]: [] };
      }
    }
    const names = this.serverNames();
    const out: Record<string, ToolDef[]> = {};
    // probe === true: old eager behavior (probe missing servers).
    const doProbe = opts?.probe === true;
    const needProbe: string[] = [];
    for (const n of names) {
      const hit = this.toolListCache.get(n);
      if (hit) {
        if (hit.length === 0 && !this.isNegativeFresh(n)) {
          this.toolListCache.delete(n);
        } else {
          const c = this.connLookupForCache(n, opts?.sessionId);
          if (c) c.lastUsed = Date.now();
          out[n] = this.filterTools(n, hit);
          continue;
        }
      }
      const live = this.connLookupForCache(n, opts?.sessionId);
      if (live?.tools) {
        live.lastUsed = Date.now();
        const filtered = this.filterTools(n, live.tools);
        this.toolListCache.set(n, filtered);
        this.probedServers.add(n);
        out[n] = filtered;
        continue;
      }
      const disk = hydrateFromDisk(n);
      if (disk) {
        this.toolListCache.set(n, disk);
        this.probedServers.add(n);
        out[n] = disk;
        continue;
      }
      // Unprobed: return [] WITHOUT spawning (unless probe === true).
      if (doProbe) {
        needProbe.push(n);
      } else {
        out[n] = [];
      }
    }
    if (needProbe.length === 0) return out;
    await Promise.all(
      needProbe.map(async (n) => {
        try {
          const tools = await this.ensureTools(n, { sessionId: opts?.sessionId });
          const filtered = this.filterTools(n, tools);
          this.toolListCache.set(n, filtered);
          out[n] = filtered;
        } catch (e) {
          const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
          this.serverErrors.set(n, msg);
          out[n] = [];
        }
      }),
    );
    return out;
  }

  /** Bust memory + negative + disk cache for server (or all) and re-probe on demand. */
  async refresh(server?: string): Promise<Record<string, ToolDef[]>> {
    const names = server ? [server] : this.serverNames();
    for (const n of names) {
      this.toolListCache.delete(n);
      this.negativeAt.delete(n);
      this.serverErrors.delete(n);
      this.probedServers.delete(n);
      for (const [key, conn] of [...this.conns.entries()]) {
        const base = key.includes("::") ? key.split("::")[0]! : key;
        if (base === n) {
          try {
            await conn.close().catch(() => {});
          } catch { /* ignore */ }
          this.conns.delete(key);
        }
      }
      try {
        getDefaultCache().deleteServerTools(n);
      } catch { /* ignore */ }
      this.negativeAt.delete(n);
    }
    if (server) {
      try {
        const tools = await this.ensureTools(server, { bypassNegative: true });
        const filtered = this.filterTools(server, tools);
        this.toolListCache.set(server, filtered);
        return { [server]: filtered };
      } catch {
        return { [server]: [] };
      }
    }
    return this.listTools(undefined, { probe: true });
  }

  /** Probe all enabled servers concurrently (clearing negative cache),
   * persist schemas to disk, return per-server status + latency. */
  async syncAll(): Promise<Record<string, { ok: boolean; toolCount: number; ms: number; error?: string }>> {
    const names = this.serverNames();
    const out: Record<string, { ok: boolean; toolCount: number; ms: number; error?: string }> = {};
    for (const n of names) {
      this.negativeAt.delete(n);
      this.serverErrors.delete(n);
      this.toolListCache.delete(n);
      this.probedServers.delete(n);
      for (const [key, c] of [...this.conns.entries()]) {
        const base = key.includes("::") ? key.split("::")[0]! : key;
        if (base === n) c.tools = null;
      }
    }
    await Promise.all(
      names.map(async (n) => {
        const t0 = Date.now();
        try {
          const tools = await this.ensureTools(n, { bypassNegative: true });
          out[n] = { ok: true, toolCount: tools.length, ms: Date.now() - t0 };
        } catch (e) {
          const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
          this.serverErrors.set(n, msg);
          out[n] = { ok: false, toolCount: 0, ms: Date.now() - t0, error: msg };
        }
      }),
    );
    return out;
  }

  private checkPermissions(raw: ServerConfig, tool: string): void {
    if (raw.allowTools && raw.allowTools.length > 0 && !raw.allowTools.includes(tool)) {
      throw new Error(`Tool "${tool}" is not in allowTools for this server`);
    }
    if (raw.denyTools?.includes(tool)) {
      throw new Error(`Tool "${tool}" is denied for this server`);
    }
  }

  isReadOnly(server: string, tool: string): boolean {
    const raw = this.servers[server];
    if (!raw) return false;
    if (raw.readOnlyTools?.includes(tool)) return true;
    const conn = this.connLookupForCache(server);
    const def = conn?.tools?.find((t) => t.name === tool)
      ?? this.toolListCache.get(server)?.find((t) => t.name === tool);
    return def?.annotations?.readOnlyHint === true;
  }

  async callTool(
    server: string,
    tool: string,
    args: unknown,
    opts: { signal?: AbortSignal; raw?: boolean; timeoutMs?: number; sessionId?: string | null } = {},
  ): Promise<unknown> {
    const raw = this.servers[server];
    if (!raw) {
      const { suggestMatches } = await import("./catalog.ts");
      const sug = suggestMatches(server, Object.keys(this.servers));
      throw new Error(`Unknown MCP server "${server}"${sug.length ? ` (did you mean: ${sug.join(", ")})?` : ""}`);
    }
    this.checkPermissions(raw, tool);
    // Negative failure cache: never re-probe broken/401 servers on every turn.
    if (this.isNegativeFresh(server)) {
      const cached = this.toolListCache.get(server);
      if (cached && cached.length === 0) {
        throw new Error(this.serverErrors.get(server) ?? `Server "${server}" unavailable (cached failure)`);
      }
    }
    const conn = this.connFor(server, opts.sessionId);
    await conn.connect(opts.signal);
    const tools = conn.tools ?? (await this.ensureTools(server, { sessionId: opts.sessionId }));
    const def = tools.find((t) => t.name === tool);
    if (!def) {
      const { suggestMatches } = await import("./catalog.ts");
      const sug = suggestMatches(tool, tools.map((t) => t.name));
      throw new Error(`Unknown tool "${tool}" on server "${server}"${sug.length ? ` (did you mean: ${sug.join(", ")})?` : ""}`);
    }
    const timeoutMs = opts.timeoutMs ?? (raw.timeoutMs ?? 30_000);
    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const combined = opts.signal
      ? AbortSignal.any([opts.signal, controller.signal])
      : controller.signal;
    try {
      const res = (await conn.sendRequest("tools/call", { name: tool, arguments: args ?? {} }, combined)) as Record<string, unknown>;
      if (res?.["isError"]) {
        const content = res["content"];
        const msg = Array.isArray(content)
          ? (content as Array<{ text?: string }>).map((b) => b.text ?? "").join("\n")
          : JSON.stringify(res).slice(0, 500);
        throw new Error(`Tool ${server}.${tool} failed: ${msg.slice(0, 500)}`);
      }
      if (opts.raw) return res;
      const unwrapped = unwrapToolResult(res ?? {}, this.artifacts);
      try {
        getDefaultCache().recordObservedOutput(server, tool, raw, unwrapped);
      } catch { /* ignore */ }
      conn.lastUsed = Date.now();
      return unwrapped;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async reap(): Promise<void> {
    if (this.closed) return;
    const now = Date.now();
    for (const [name, conn] of [...this.conns]) {
      if (now - conn.lastUsed > this.idleMs && !((conn as unknown as { connecting: unknown }).connecting ?? null)) {
        // Only reap idle connections with no pending requests.
        if ((conn as unknown as { pending: Map<string, unknown> }).pending?.size === 0) {
          await conn.close().catch(() => {});
          this.conns.delete(name);
        }
      }
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    await Promise.all([...this.conns.values()].map((c) => c.close().catch(() => {})));
    this.conns.clear();
  }

  /** Expose depth env/headers helpers for stdio/http children. */
  childEnv(): Record<string, string> {
    return depthEnvForChild(this.env);
  }
  childHeaders(h: Record<string, string>): Record<string, string> {
    return depthHeadersForChild(h, this.env);
  }
}
