// src/mcp.ts — upstream MCP JSON-RPC 2.0 handler exposing exactly 1 tool: execute.
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { TenonRuntime } from "@orkestrate/tenon";
import { ArtifactStore, collectArtifactHandles, handlesToMcpContent, isArtifactHandle } from "./artifacts.ts";
import { buildExecuteDescription, rankCatalogWithRuntime } from "./catalog.ts";
import type { McpPool } from "./client.ts";
import { MCP_PROTOCOL_VERSIONS } from "./client.ts";
import { getDefaultCache } from "./cache.ts";
import { isRecursionRefused } from "./config.ts";
import type { WorkerPoolSandbox } from "./sandbox.ts";
import type { EngineApi } from "./parts/engine-psychoscript.ts";

export const EXECUTE_TOOL_NAME = "execute";
export const MAX_OUTPUT_BYTES = 64 * 1024;

export type UpstreamDeps = {
  pool: McpPool;
  sandbox: WorkerPoolSandbox;
  artifacts?: ArtifactStore;
  version?: string;
  /** Tenon runtime: `codemode.engine` + `codemode.search` resolve through it. */
  runtime?: TenonRuntime | null;
};

export type JsonRpcReq = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

export function executeToolDefinition(description: string): Record<string, unknown> {
  return {
    name: EXECUTE_TOOL_NAME,
    description,
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "JavaScript/TypeScript code to run. Use mcp.<server>.<tool>(args)." },
        timeoutMs: { type: "number", description: "Per-execution timeout in ms (default 30000)." },
        checkpoint: { type: "string", description: "Checkpoint id to resume/replay from a previous crash." },
      },
      required: ["code"],
    },
    annotations: { readOnlyHint: false },
  };
}

export function truncateText(text: string, maxBytes = MAX_OUTPUT_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false };
  let cut = text;
  while (Buffer.byteLength(cut, "utf8") > maxBytes - 64) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  return { text: cut + `\n…[truncated ${bytes - Buffer.byteLength(cut, "utf8")} bytes]`, truncated: true };
}

export function formatExecuteResult(value: unknown, store: ArtifactStore): { content: Array<Record<string, unknown>>; truncated: boolean } {
  const handles = collectArtifactHandles(value);
  const content: Array<Record<string, unknown>> = [];
  // Strip handles from JSON for the text payload (keep tiny descriptors).
  const cleaned = JSON.parse(JSON.stringify(value ?? null, (_k, v) => (isArtifactHandle(v) ? { $artifact: v.$artifact, type: v.type, mimeType: v.mimeType, bytes: v.bytes } : v)));
  const { text, truncated } = truncateText(typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned, null, 2));
  content.push({ type: "text", text });
  for (const b of handlesToMcpContent(handles, store)) content.push(b);
  return { content, truncated };
}

export class UpstreamHandler {
  private pool: McpPool;
  private sandbox: WorkerPoolSandbox;
  private store: ArtifactStore;
  private version: string;
  private runtime: TenonRuntime | null;
  /** Keyed by `${sessionId}:${reqId}` so concurrent agents sharing JSON-RPC
   * ids (1, 2, 3) never overwrite or cancel each other. */
  private inflight = new Map<string, AbortController>();
  private defaultSessionId = "cm-default";

  constructor(deps: UpstreamDeps) {
    this.pool = deps.pool;
    this.sandbox = deps.sandbox;
    this.store = deps.artifacts ?? this.pool.store;
    this.version = deps.version ?? "0.1.0";
    this.runtime = deps.runtime ?? null;
  }

  /** Attach (or detach) the Tenon runtime after construction (daemon path). */
  attachRuntime(runtime: TenonRuntime | null): void {
    this.runtime = runtime;
  }

  /** Resolve the live ExecutionEngine from `codemode.engine` (null when custom). */
  private scopedEngine(): EngineApi | null {
    try {
      const engine = this.runtime?.use<EngineApi>("codemode.engine");
      if (engine && typeof (engine as EngineApi).execute === "function") return engine as EngineApi;
    } catch { /* ignore */ }
    return null;
  }

  /** Execute through the scoped engine when mounted, else the sandbox. */
  async executeViaEngine(params: {
    code: string;
    timeoutMs?: number;
    checkpoint?: string;
    signal?: AbortSignal;
    sessionId?: string | null;
  }): Promise<{ value: unknown; logs: string[]; checkpoint: string }> {
    const engine = this.scopedEngine();
    if (engine) {
      const res = await engine.execute(params);
      return {
        value: res.value,
        logs: Array.isArray(res.logs) ? res.logs as string[] : [],
        checkpoint: typeof res.checkpoint === "string" ? res.checkpoint : "",
      };
    }
    return this.sandbox.execute(params);
  }

  /** Session id for an incoming request (Mcp-Session-Id header or default). */
  sessionOf(req?: { sessionId?: string | null }): string {
    return req?.sessionId ?? this.defaultSessionId;
  }

  private inflightKey(sessionId: string, id: string | number): string {
    return `${sessionId}:${String(id)}`;
  }

  /** Negotiate protocol version: echo highest client-supported, default 2025-11-25. */
  negotiateProtocolVersion(clientVersion?: string): string {
    if (clientVersion && MCP_PROTOCOL_VERSIONS.includes(clientVersion)) return clientVersion;
    return "2025-11-25";
  }

  async describe(): Promise<string> {
    const lists = await this.pool.listTools();
    const probed = this.pool.probedSnapshot();
    const servers: Record<string, { tools: { name: string; description?: string; inputSchema?: unknown; outputSchema?: unknown; observedOutput?: null; readOnlyHint?: boolean }[]; probed?: boolean }> = {};
    for (const [srv, tools] of Object.entries(lists)) {
      const lazy = tools.length === 0 && !probed.has(srv);
      servers[srv] = {
        ...(lazy ? { probed: false as const } : {}),
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema,
          observedOutput: getDefaultCache().getObserved(srv, t.name),
          readOnlyHint: this.pool.isReadOnly(srv, t.name),
        })),
      };
    }
    for (const srv of this.pool.serverNames()) {
      if (!(srv in servers)) {
        servers[srv] = { probed: false, tools: [] };
      }
    }
    // Mounted Search provider (`codemode.search` slot) re-ranks the catalog when present.
    try {
      if (this.runtime) {
        const ranked = await rankCatalogWithRuntime(servers, this.runtime, "");
        return buildExecuteDescription(ranked);
      }
    } catch { /* fail-open: fall through to unranked catalog */ }
    return buildExecuteDescription(servers);
  }

  async handle(req: JsonRpcReq, opts?: { sessionId?: string | null }): Promise<Record<string, unknown> | null> {
    const id = req.id ?? null;
    const sessionId = opts?.sessionId ?? this.defaultSessionId;
    try {
      switch (req.method) {
        case "initialize": {
          const clientVersion = (req.params as Record<string, unknown> | undefined)?.["protocolVersion"] as string | undefined;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: this.negotiateProtocolVersion(clientVersion),
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: "codemode", version: this.version },
            },
          };
        }
        case "notifications/initialized":
          return null; // notifications: no response.
        case "notifications/cancelled": {
          const target = (req.params as Record<string, unknown> | undefined)?.["requestId"];
          if (typeof target === "string" || typeof target === "number") {
            const key = this.inflightKey(sessionId, target);
            this.inflight.get(key)?.abort();
            this.inflight.delete(key);
          }
          return null;
        }
        case "ping":
          return { jsonrpc: "2.0", id, result: {} };
        case "tools/list": {
          const description = await this.describe();
          return { jsonrpc: "2.0", id, result: { tools: [executeToolDefinition(description)] } };
        }
        case "tools/call": {
          const params = req.params ?? {};
          if (params["name"] !== EXECUTE_TOOL_NAME) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool "${String(params["name"])}" (only "execute" is exposed)` } };
          }
          if (isRecursionRefused(process.env)) {
            return { jsonrpc: "2.0", id, error: { code: -32603, message: "codemode recursion depth exceeded (>= 2); refusing to wrap codemode" } };
          }
          const args = (params["arguments"] ?? {}) as Record<string, unknown>;
          const code = String(args["code"] ?? "");
          if (!code) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing required field \"code\"" } };
          }
          const timeoutMs = typeof args["timeoutMs"] === "number" ? args["timeoutMs"] : undefined;
          const checkpoint = typeof args["checkpoint"] === "string" ? args["checkpoint"] : undefined;
          const controller = new AbortController();
          const key = id !== null ? this.inflightKey(sessionId, id) : null;
          if (key !== null) {
            this.inflight.set(key, controller);
            controller.signal.addEventListener("abort", () => this.inflight.delete(key), { once: true });
          }
          try {
            const res = await this.executeViaEngine({ code, timeoutMs, checkpoint, signal: controller.signal, sessionId });
            const { content } = formatExecuteResult(res.value, this.store);
            // Merge sandbox logs as prefix text block.
            if (res.logs.length > 0) {
              content.unshift({ type: "text", text: res.logs.slice(0, 20).join("\n").slice(0, 4000) });
            }
            // Bound structuredContent: never duplicate huge untruncated values.
            // Only include `value` when serialized size <= 4096 bytes; otherwise
            // emit a truncated marker and keep content[0].text as canonical output.
            let structuredContent: Record<string, unknown>;
            try {
              const size = Buffer.byteLength(JSON.stringify(res.value) ?? "", "utf8");
              if (size <= 4096) structuredContent = { value: res.value, checkpoint: res.checkpoint };
              else structuredContent = { truncated: true, checkpoint: res.checkpoint };
            } catch {
              structuredContent = { truncated: true, checkpoint: res.checkpoint };
            }
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content,
                structuredContent,
                isError: false,
              },
            };
          } catch (e) {
            const err = e as Error & { checkpoint?: string; kind?: string };
            const cp = (err as Record<string, unknown>)["checkpoint"];
            const text = `Execute failed (${(err as Record<string, unknown>)["kind"] ?? "Error"}): ${err.message}${cp ? `\nRetry with checkpoint: "${String(cp)}"` : ""}`;
            const { text: t } = truncateText(text);
            return {
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: t }], isError: true, structuredContent: { error: err.message, checkpoint: cp ?? null } },
            };
          } finally {
            if (key !== null) this.inflight.delete(key);
          }
        }
        default:
          return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } };
      }
    } catch (e) {
      return { jsonrpc: "2.0", id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } };
    }
  }
}

// ---------------------------------------------------------------------------
// stdio / HTTP transports for the upstream side
// ---------------------------------------------------------------------------

export async function serveStdio(handler: UpstreamHandler): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  const stdin = Bun.stdin.stream().getReader();
  const write = (msg: unknown) => {
    process.stdout.write(JSON.stringify(msg) + "\n");
  };
  for (;;) {
    const { done, value } = await stdin.read();
    if (done) break;
    buf += dec.decode(value as Uint8Array, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let req: JsonRpcReq;
      try {
        req = JSON.parse(line) as JsonRpcReq;
      } catch {
        continue;
      }
      // Concurrent dispatch: keep reading stdin while tools/call (execute)
      // is in flight so notifications/cancelled aborts running scripts.
      void handler.handle(req).then((res) => {
        if (res) write(res);
      }).catch((e) => {
        const id = (req as JsonRpcReq)?.id ?? null;
        if (id !== null && id !== undefined) {
          write({ jsonrpc: "2.0", id, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } });
        }
      });
    }
  }
}

export function createHttpApp(handler: UpstreamHandler, opts: { authToken?: string; onRequest?: (req: Request) => void } = {}): {
  fetch: (req: Request) => Promise<Response>;
} {
  const isLoopbackHost = (h: string): boolean => {
    const n = h.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    return n === "127.0.0.1" || n === "localhost" || n === "::1";
  };
  const parseHostHeader = (host: string): string => {
    const t = host.trim();
    if (t.startsWith("[")) {
      const end = t.indexOf("]");
      if (end >= 0) return t.slice(1, end);
      return t;
    }
    // Strip port (but not for bare IPv6 without brackets — handled above).
    const colon = t.lastIndexOf(":");
    if (colon >= 0 && t.indexOf(":") === colon) return t.slice(0, colon);
    if (colon >= 0 && /^\d+$/.test(t.slice(colon + 1))) {
      // Host with port and no brackets (e.g. 127.0.0.1:3779)
      return t.slice(0, colon);
    }
    return t;
  };
  const bearerMatches = (got: string | null, want: string): boolean => {
    if (!got) return false;
    const m = got.match(/^Bearer\s+(.+)$/);
    if (!m) return false;
    const token = m[1]!.trim();
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(want, "utf8");
    if (a.length !== b.length) return false;
    try {
      return timingSafeEqual(a, b);
    } catch {
      return false;
    }
  };
  return {
    fetch: async (req: Request) => {
      try {
        opts.onRequest?.(req);
      } catch { /* ignore */ }
      // Loopback-only Host enforcement.
      try {
        const hostHeader = req.headers.get("host");
        const rawHost = hostHeader ?? new URL(req.url).hostname;
        const hostname = parseHostHeader(rawHost);
        if (!isLoopbackHost(hostname)) {
          return new Response("Forbidden: loopback only", { status: 403 });
        }
      } catch {
        return new Response("Forbidden", { status: 403 });
      }
      // Cross-origin Origin enforcement (same loopback allowlist).
      const origin = req.headers.get("origin");
      if (origin) {
        try {
          const u = new URL(origin);
          if (!isLoopbackHost(u.hostname)) {
            return new Response("Forbidden: cross-origin", { status: 403 });
          }
        } catch {
          return new Response("Forbidden: bad origin", { status: 403 });
        }
      }
      const url = new URL(req.url);
      if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      if (url.pathname === "/status") {
        return new Response(JSON.stringify({ ok: true, tool: EXECUTE_TOOL_NAME }), { headers: { "content-type": "application/json" } });
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        if (opts.authToken) {
          const got = req.headers.get("authorization");
          if (!bearerMatches(got, opts.authToken)) {
            return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
          }
        }
        const accept = req.headers.get("accept") ?? "";
        const incoming = req.headers.get("mcp-session-id") ?? req.headers.get("x-codemode-session") ?? undefined;
        const clientVersion = req.headers.get("mcp-protocol-version") ?? undefined;
        const body = (await req.json().catch(() => null)) as JsonRpcReq | null;
        if (!body) return new Response("bad request", { status: 400 });
        // Mint a real UUID for initialize when the client did not send one.
        let effective = incoming;
        if (body.method === "initialize" && !effective) effective = randomUUID();
        // Stash negotiated client version for initialize.
        if (clientVersion && body.method === "initialize") {
          body.params = { ...(body.params ?? {}), protocolVersion: (body.params as Record<string, unknown> | undefined)?.["protocolVersion"] ?? clientVersion };
        }
        const res = await handler.handle(body, { sessionId: effective });
        if (!res) return new Response(null, { status: 202 });
        const sid = (res as Record<string, unknown>)["sessionId"] as string | undefined;
        const outSid = sid ?? effective;
        const hdrs: Record<string, string> = outSid ? { "mcp-session-id": outSid } : {};
        if (accept.includes("text/event-stream")) {
          const sse = `event: message\ndata: ${JSON.stringify(res)}\n\n`;
          return new Response(sse, { headers: { "content-type": "text/event-stream", ...hdrs } });
        }
        return new Response(JSON.stringify(res), { headers: { "content-type": "application/json", ...hdrs } });
      }
      return new Response("not found", { status: 404 });
    },
  };
}
