// src/daemon.ts — shared local daemon (unix socket + optional loopback HTTP).
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TenonRuntime } from "@orkestrate/tenon";
import { ArtifactStore } from "./artifacts.ts";
import { McpPool } from "./client.ts";
import { configFingerprint, hasLocalConfig, isProjectTrusted, loadConfig, resolveConfigPaths, type ServerMap } from "./config.ts";
import { createHttpApp, UpstreamHandler } from "./mcp.ts";
import { WorkerPoolSandbox } from "./sandbox.ts";
import { buildCodemodeApp, engineOf, loadCodemodeLayers, loadPartFile } from "./tenon.ts";
import {
  daemonSockPath,
  ensureDir700,
  httpTokenCandidates,
  httpTokenPath as kernelHttpTokenPath,
  legacyHttpTokenPath as kernelLegacyHttpTokenPath,
} from "./kernel/paths.ts";

export function sockPath(): string {
  return daemonSockPath();
}

export function httpTokenPath(): string {
  return kernelHttpTokenPath();
}

/** Legacy v0.1.0 HTTP token path (read via fallback only). */
export function legacyHttpTokenPath(): string {
  return kernelLegacyHttpTokenPath();
}

export function loadOrCreateHttpToken(): string {
  const envTok = process.env["ORKESTRATE_CODEMODE_HTTP_TOKEN"];
  if (envTok && !envTok.includes("/") && envTok.length >= 8) return envTok;
  const explicitPath = envTok && envTok.includes("/") ? envTok : null;
  const candidates = explicitPath ? [explicitPath] : httpTokenCandidates();
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const raw = readFileSync(p, "utf8").trim();
        if (raw) return raw;
      }
    } catch { /* ignore */ }
  }
  const tok = randomBytes(32).toString("hex");
  const p = explicitPath ?? kernelHttpTokenPath();
  try {
    ensureDir700(dirname(p));
    writeFileSync(p, tok + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(p, 0o600);
    } catch { /* ignore */ }
  } catch { /* ignore */ }
  return tok;
}

export type DaemonParts = {
  pool: McpPool;
  sandbox: WorkerPoolSandbox;
  handler: UpstreamHandler;
  artifacts: ArtifactStore;
  /** The Tenon runtime owning this parts set (slots: codemode.*). */
  tenon: TenonRuntime;
  /** Resolves when boot + filesystem layers finish (never rejects). */
  tenonBooted: Promise<void>;
};

export function createDaemonParts(servers: ServerMap, env?: NodeJS.ProcessEnv, opts: { cwd?: string } = {}): DaemonParts {
  const artifacts = new ArtifactStore();
  const pool = new McpPool(servers, { artifacts, env });
  const sandbox = new WorkerPoolSandbox({ pool });
  const tenon = new TenonRuntime(buildCodemodeApp({ pool, sandbox, artifacts }));
  // Route tool calls through codemode.policy / codemode.connector.
  // Slot lookups are lazy + fail-open, so attaching before boot is safe.
  sandbox.attachRuntime({ runtime: tenon });
  const handler = new UpstreamHandler({ pool, sandbox, artifacts, runtime: tenon });
  const cwd = opts.cwd ?? process.cwd();
  const tenonBooted = (async (): Promise<void> => {
    await tenon.boot();
    // User parts + trusted repo overlay (failures => diagnostics, never throw).
    await loadCodemodeLayers(tenon, { cwd });
  })().catch((e: unknown) => {
    tenon.diagnostics.push({ code: "E_BOOT", message: e instanceof Error ? e.message : String(e) });
  });
  return { pool, sandbox, handler, artifacts, tenon, tenonBooted };
}

/** Execute through the mounted `codemode.engine` when live, else the sandbox. */
export async function executeViaParts(
  parts: DaemonParts,
  params: { code: string; timeoutMs?: number; checkpoint?: string; signal?: AbortSignal; suspendSignal?: AbortSignal; sessionId?: string | null },
): Promise<{ value: unknown; logs: string[]; checkpoint: string; suspended?: boolean; snapshotBytes?: number }> {
  const engine = engineOf(parts.tenon);
  if (engine) {
    const res = await engine.execute(params);
    return {
      value: res.value,
      logs: Array.isArray(res.logs) ? (res.logs as string[]) : [],
      checkpoint: typeof res.checkpoint === "string" ? res.checkpoint : "",
      ...(res.suspended !== undefined ? { suspended: res.suspended } : {}),
      ...(res.snapshotBytes !== undefined ? { snapshotBytes: res.snapshotBytes } : {}),
    };
  }
  const res = await parts.sandbox.execute(params);
  return {
    value: res.value,
    logs: res.logs,
    checkpoint: res.checkpoint,
    ...(res.suspended !== undefined ? { suspended: res.suspended } : {}),
    ...(res.snapshotBytes !== undefined ? { snapshotBytes: res.snapshotBytes } : {}),
  };
}

export class Daemon {
  private bunServer: ReturnType<typeof Bun.serve> | null = null;
  private httpServer: ReturnType<typeof Bun.serve> | null = null;
  readonly parts: DaemonParts;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private lastUsed = Date.now();
  private lastFingerprint: string | null = null;
  private lastKnownGood: ServerMap;
  private cwdParts = new Map<string, DaemonParts>();
  private cwdFingerprints = new Map<string, string>();
  httpAuthToken: string | null = null;

  constructor(servers: ServerMap, env?: NodeJS.ProcessEnv, private idleMs = 5 * 60 * 1000) {
    this.parts = createDaemonParts(servers, env);
    this.lastKnownGood = { ...servers };
    try {
      this.lastFingerprint = configFingerprint({});
    } catch {
      this.lastFingerprint = null;
    }
  }

  /** Hot-reload check (~5us stat fingerprint) before handling requests.
   * Keeps last-known-good servers on mid-edit malformed JSON. */
  maybeReloadConfig(cwd?: string): ServerMap {
    let fp: string | null = null;
    try {
      fp = configFingerprint(cwd ? { cwd } : {});
    } catch {
      return this.lastKnownGood;
    }
    const key = cwd ?? "";
    const prev = cwd ? (this.cwdFingerprints.get(key) ?? null) : this.lastFingerprint;
    if (prev !== null && fp === prev) {
      return cwd ? (this.cwdParts.get(key)?.pool ? this.serversOf(this.cwdParts.get(key)!) : this.lastKnownGood) : this.lastKnownGood;
    }
    // Detect malformed JSON before loadConfig swallows it (readJsonFile returns null).
    try {
      for (const p of resolveConfigPaths(cwd ? { cwd } : {})) {
        if (!existsSync(p)) continue;
        const raw = readFileSync(p, "utf8");
        if (!raw.trim()) continue;
        JSON.parse(raw);
      }
    } catch {
      // Mid-edit malformed JSON: keep last-known-good.
      return this.lastKnownGood;
    }
    try {
      const next = loadConfig(cwd ? { cwd } : {});
      this.lastKnownGood = { ...next };
      if (cwd) this.cwdFingerprints.set(key, fp);
      else this.lastFingerprint = fp;
      // Update the relevant pool(s) with hash diff (hot servers stay connected).
      if (cwd) {
        const parts = this.cwdParts.get(key);
        if (parts) parts.pool.updateServers(next);
      } else {
        this.parts.pool.updateServers(next);
        for (const parts of this.cwdParts.values()) {
          // Refresh global view inside per-cwd pools: recompute effective config.
          try {
            const eff = loadConfig({ cwd: (parts as unknown as { __cwd?: string }).__cwd });
            parts.pool.updateServers(eff);
          } catch { /* ignore */ }
        }
      }
      return next;
    } catch {
      return this.lastKnownGood;
    }
  }

  private serversOf(parts: DaemonParts): ServerMap {
    const out: ServerMap = {};
    for (const n of parts.pool.serverNames()) {
      const raw = parts.pool.rawConfigOf(n);
      if (raw) out[n] = raw;
    }
    return out;
  }

  /** Resolve effective servers for a cwd: global + <cwd>/.codemode.json.
   * ONLY allocates a dedicated cwd entry when cwd has an EXISTING, TRUSTED
   * <cwd>/.codemode.json. Otherwise ALWAYS returns the shared this.parts.
   * Capped at 8 entries (LRU eviction closing evicted pools/workers). */
  partsFor(cwd?: string): DaemonParts {
    if (!cwd) {
      this.maybeReloadConfig();
      return this.parts;
    }
    const resolved = resolve(cwd);
    let hasTrustedLocal = false;
    try {
      hasTrustedLocal = hasLocalConfig(resolved) && isProjectTrusted(resolved);
    } catch {
      hasTrustedLocal = false;
    }
    if (!hasTrustedLocal) {
      this.maybeReloadConfig();
      return this.parts;
    }
    let parts = this.cwdParts.get(resolved);
    if (!parts) {
      // LRU cap: evict oldest when at capacity.
      if (this.cwdParts.size >= 8) {
        const oldest = this.cwdParts.keys().next().value as string | undefined;
        if (oldest) {
          const evicted = this.cwdParts.get(oldest);
          this.cwdParts.delete(oldest);
          this.cwdFingerprints.delete(oldest);
          if (evicted) {
            void evicted.sandbox.close().catch(() => {});
            void evicted.pool.closeAll().catch(() => {});
          }
        }
      }
      let effective: ServerMap;
      try {
        effective = loadConfig({ cwd: resolved });
      } catch {
        effective = { ...this.lastKnownGood };
      }
      parts = createDaemonParts(effective, process.env, { cwd: resolved });
      (parts as unknown as { __cwd?: string }).__cwd = resolved;
      this.cwdParts.set(resolved, parts);
      try {
        this.cwdFingerprints.set(resolved, configFingerprint({ cwd: resolved }));
      } catch { /* ignore */ }
      return parts;
    }
    // LRU touch: re-insert to mark most-recently-used.
    this.cwdParts.delete(resolved);
    this.cwdParts.set(resolved, parts);
    this.maybeReloadConfig(resolved);
    return parts;
  }

  /** Async variant: sync parts + awaited Tenon boot/layers before executing. */
  async partsForAsync(cwd?: string): Promise<DaemonParts> {
    const parts = this.partsFor(cwd);
    await parts.tenonBooted;
    return parts;
  }

  /** Serve unix socket (JSON {op:"execute"|"list"|"sync", ...}) + optional HTTP app. */
  async listen(opts: { httpPort?: number; noAuth?: boolean; authToken?: string } = {}): Promise<void> {
    const sock = sockPath();
    try {
      mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
      if (existsSync(sock)) unlinkSync(sock);
    } catch { /* ignore */ }
    const touch = () => {
      this.lastUsed = Date.now();
    };
    // HTTP bearer token: persisted 0o600 owner token unless --no-auth or explicit token.
    let httpToken: string | null = null;
    if (!opts.noAuth) {
      httpToken = opts.authToken ?? loadOrCreateHttpToken();
      this.httpAuthToken = httpToken;
    } else {
      this.httpAuthToken = null;
    }
    const pickParts = (req: Request): DaemonParts => {
      const cwd = req.headers.get("x-codemode-cwd") ?? undefined;
      return this.partsFor(cwd ?? undefined);
    };
    const pickPartsAsync = async (req: Request): Promise<DaemonParts> => {
      const cwd = req.headers.get("x-codemode-cwd") ?? undefined;
      return this.partsForAsync(cwd ?? undefined);
    };
    // Ensure boot + user parts / repo overlay loaded before serving.
    await this.parts.tenonBooted;
    const appFor = (parts: DaemonParts) => createHttpApp(parts.handler, httpToken ? { authToken: httpToken } : {});
    const routes: Record<string, (req: Request) => Promise<Response>> = {
      "/mcp": async (req) => {
        touch();
        this.maybeReloadConfig(req.headers.get("x-codemode-cwd") ?? undefined);
        const parts = await pickPartsAsync(req);
        const app = appFor(parts);
        const fwd = new Request(`http://127.0.0.1${new URL(req.url).pathname}`, req);
        // Propagate session headers into the HTTP app.
        return app.fetch(fwd);
      },
      // Single JSON-RPC request/response bridge (used by `codemode mcp` proxy).
      "/rpc": async (req) => {
        touch();
        const parts = await pickPartsAsync(req);
        this.maybeReloadConfig(req.headers.get("x-codemode-cwd") ?? undefined);
        const body = (await req.json().catch(() => null)) as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> } | null;
        if (!body || body.method === undefined) return new Response("bad request", { status: 400 });
        const sessionId = req.headers.get("x-codemode-session") ?? req.headers.get("mcp-session-id") ?? undefined;
        const res = await parts.handler.handle({ jsonrpc: "2.0", id: body.id ?? null, method: body.method, params: body.params }, { sessionId });
        // Notifications get no response; acknowledge with 202.
        if (!res) return new Response(null, { status: 202 });
        return new Response(JSON.stringify(res), { headers: { "content-type": "application/json" } });
      },
      "/health": () => Promise.resolve(new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } })),
      "/status": async (req) => {
        touch();
        const parts = await pickPartsAsync(req);
        this.maybeReloadConfig(req.headers.get("x-codemode-cwd") ?? undefined);
        return new Response(JSON.stringify({ ok: true, servers: parts.pool.serverNames() }), { headers: { "content-type": "application/json" } });
      },
      "/exec": async (req) => {
        touch();
        const parts = await pickPartsAsync(req);
        this.maybeReloadConfig(req.headers.get("x-codemode-cwd") ?? undefined);
        const body = (await req.json().catch(() => ({}))) as { code?: string; timeoutMs?: number; checkpoint?: string };
        const sessionId = req.headers.get("x-codemode-session") ?? undefined;
        try {
          const res = await executeViaParts(parts, { code: String(body.code ?? ""), timeoutMs: body.timeoutMs, checkpoint: body.checkpoint, sessionId });
          return new Response(JSON.stringify({ ok: true, value: res.value, checkpoint: res.checkpoint, logs: res.logs }), { headers: { "content-type": "application/json" } });
        } catch (e) {
          const cp = (e as Record<string, unknown>)?.["checkpoint"];
          const logs = (e as Record<string, unknown>)?.["logs"];
          return new Response(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e), checkpoint: cp ?? null, logs: Array.isArray(logs) ? logs : [] }), { headers: { "content-type": "application/json" } });
        }
      },
      "/sync": async (req) => {
        touch();
        const parts = pickParts(req);
        await parts.pool.prewarm(parts.pool.serverNames());
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      },
      "/refresh": async (req) => {
        touch();
        const parts = pickParts(req);
        const url = new URL(req.url);
        const server = url.searchParams.get("server") ?? undefined;
        let bodyServer: string | undefined;
        try {
          const b = (await req.json().catch(() => null)) as { server?: string } | null;
          if (b?.server) bodyServer = b.server;
        } catch { /* GET without body */ }
        const lists = await parts.pool.refresh(server ?? bodyServer);
        return new Response(JSON.stringify({ ok: true, servers: Object.keys(lists) }), { headers: { "content-type": "application/json" } });
      },
      "/shutdown": async () => {
        touch();
        // Respond first, then stop on next tick so the response flushes.
        setTimeout(() => void this.stop().then(() => process.exit(0)).catch(() => process.exit(0)), 50);
        return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      },
      // Unix-socket ONLY mechanic routes (never mounted on the loopback HTTP
      // app): live Tenon part swap + inspection. MCP `tools/list` stays
      // exactly ["execute"] on every transport.
      "/swap": async (req) => {
        touch();
        const parts = await pickPartsAsync(req);
        const body = (await req.json().catch(() => null)) as { file?: unknown; slot?: unknown } | null;
        const file = typeof body?.file === "string" ? body.file : "";
        const slot = typeof body?.slot === "string" && body.slot.length > 0 ? body.slot : undefined;
        if (!file) {
          return new Response(JSON.stringify({ ok: false, error: "missing file" }), { status: 400, headers: { "content-type": "application/json" } });
        }
        const cwd = req.headers.get("x-codemode-cwd") ?? process.cwd();
        try {
          const { resolve } = await import("node:path");
          const abs = resolve(file);
          const repoRoot = resolve(cwd, ".codemode");
          if ((abs === repoRoot || abs.startsWith(repoRoot + "/")) && !isProjectTrusted(cwd)) {
            return new Response(JSON.stringify({ ok: false, error: `untrusted repo part ${abs} refused — run 'codemode trust' to enable` }), { status: 403, headers: { "content-type": "application/json" } });
          }
          let def: import("./tenon.ts").PartDef;
          try {
            def = await loadPartFile(abs);
          } catch (e) {
            return new Response(JSON.stringify({ ok: false, error: `swap refused (old provider live): ${e instanceof Error ? e.message : String(e)}` }), { status: 400, headers: { "content-type": "application/json" } });
          }
          if (slot !== undefined && def.slot !== slot && def.id !== slot) {
            return new Response(JSON.stringify({ ok: false, error: `slot mismatch: part targets ${def.slot} (id ${def.id}), asked for ${slot}` }), { status: 400, headers: { "content-type": "application/json" } });
          }
          const res = await parts.tenon.swapPart(def);
          if (!res.ok) {
            return new Response(JSON.stringify({ ok: false, error: res.diagnostic?.message ?? "swap failed, rolled back (old provider live)" }), { status: 400, headers: { "content-type": "application/json" } });
          }
          return new Response(JSON.stringify({ ok: true, id: def.id, slot: def.slot, version: def.version }), { headers: { "content-type": "application/json" } });
        } catch (e) {
          return new Response(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }), { status: 400, headers: { "content-type": "application/json" } });
        }
      },
      "/inspect": async (req) => {
        touch();
        const parts = await pickPartsAsync(req);
        return new Response(JSON.stringify({ ok: true, parts: parts.tenon.inspectAll(), diagnostics: parts.tenon.diagnostics }), { headers: { "content-type": "application/json" } });
      },
    };
    this.bunServer = Bun.serve({
      unix: sock,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        const route = routes[path];
        if (route) return route(req);
        // Socket JSON-RPC-ish fallback: POST / with {op,...}.
        if (req.method === "POST") {
          touch();
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const parts = await pickPartsAsync(req);
          const sessionId = req.headers.get("x-codemode-session") ?? undefined;
          if (body["op"] === "execute") {
            try {
              const res = await executeViaParts(parts, {
                code: String(body["code"] ?? ""),
                timeoutMs: typeof body["timeoutMs"] === "number" ? (body["timeoutMs"] as number) : undefined,
                checkpoint: typeof body["checkpoint"] === "string" ? (body["checkpoint"] as string) : undefined,
                sessionId: (body["sessionId"] as string | undefined) ?? sessionId,
              });
              return new Response(JSON.stringify({ ok: true, value: res.value, checkpoint: res.checkpoint, logs: res.logs }), { headers: { "content-type": "application/json" } });
            } catch (e) {
              const cp = (e as Record<string, unknown>)?.["checkpoint"];
              const logs = (e as Record<string, unknown>)?.["logs"];
              return new Response(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e), checkpoint: cp ?? null, logs: Array.isArray(logs) ? logs : [] }), { headers: { "content-type": "application/json" } });
            }
          }
          if (body["op"] === "sync") {
            await parts.pool.prewarm(parts.pool.serverNames());
            return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
          }
          if (body["op"] === "refresh") {
            const lists = await parts.pool.refresh(typeof body["server"] === "string" ? (body["server"] as string) : undefined);
            return new Response(JSON.stringify({ ok: true, servers: Object.keys(lists) }), { headers: { "content-type": "application/json" } });
          }
          if (body["op"] === "shutdown") {
            setTimeout(() => void this.stop().then(() => process.exit(0)).catch(() => process.exit(0)), 50);
            return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
          }
        }
        return new Response("not found", { status: 404 });
      },
    } as Parameters<typeof Bun.serve>[0]);
    try {
      chmodSync(sock, 0o600);
    } catch { /* ignore */ }
    if (opts.httpPort !== undefined) {
      const httpFetch = async (req: Request): Promise<Response> => {
        const cwd = req.headers.get("x-codemode-cwd") ?? undefined;
        this.maybeReloadConfig(cwd ?? undefined);
        const parts = await this.partsForAsync(cwd ?? undefined);
        const app = createHttpApp(parts.handler, httpToken ? { authToken: httpToken } : {});
        const fwdUrl = new URL(req.url);
        const fwd = new Request(`http://127.0.0.1${fwdUrl.pathname}${fwdUrl.search}`, req);
        return app.fetch(fwd);
      };
      this.httpServer = Bun.serve({ port: opts.httpPort, hostname: "127.0.0.1", fetch: httpFetch });
    }
    if (this.idleMs > 0) {
      this.lastUsed = Date.now();
      this.idleTimer = setInterval(() => {
        // Idle reaper: exit the daemon process when nothing used it for idleMs.
        // closeAll/stop also terminate workers + downstream connections.
        if (Date.now() - this.lastUsed > this.idleMs) {
          void this.stop().then(() => process.exit(0)).catch(() => process.exit(0));
        }
      }, Math.min(this.idleMs, 60_000));
      this.idleTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    try {
      this.bunServer?.stop(true);
    } catch { /* ignore */ }
    this.bunServer = null;
    try {
      this.httpServer?.stop(true);
    } catch { /* ignore */ }
    this.httpServer = null;
    await this.parts.sandbox.close().catch(() => {});
    await this.parts.pool.closeAll().catch(() => {});
    for (const parts of this.cwdParts.values()) {
      await parts.sandbox.close().catch(() => {});
      await parts.pool.closeAll().catch(() => {});
    }
    this.cwdParts.clear();
    try {
      if (existsSync(sockPath())) unlinkSync(sockPath());
    } catch { /* ignore */ }
  }
}

export async function daemonReachable(): Promise<boolean> {
  const sock = sockPath();
  if (!existsSync(sock)) return false;
  try {
    const res = await fetch("http://localhost/health", { unix: sock } as unknown as RequestInit);
    return res.ok;
  } catch {
    return false;
  }
}

export async function daemonSwap(
  file: string,
  opts: { slot?: string; cwd?: string } = {},
): Promise<{ reachable: boolean; ok: boolean; id?: string; slot?: string; version?: string; error?: string }> {
  if (!(await daemonReachable())) {
    return { reachable: false, ok: false, error: "daemon not running" };
  }
  try {
    const res = await fetch("http://localhost/swap", {
      unix: sockPath(),
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-codemode-cwd": opts.cwd ?? process.cwd(),
      },
      body: JSON.stringify({ file, slot: opts.slot }),
    } as unknown as RequestInit);
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      id?: string;
      slot?: string;
      version?: string;
      error?: string;
    } | null;
    if (res.ok && body?.ok) {
      return { reachable: true, ok: true, id: body.id, slot: body.slot, version: body.version };
    }
    return { reachable: true, ok: false, error: body?.error ?? `swap failed (status ${res.status})` };
  } catch (e) {
    return { reachable: true, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Ensure a daemon is running; spawn detached `index.ts __daemon-start` if not. */
export async function ensureDaemon(servers: ServerMap, opts: { httpPort?: number } = {}): Promise<void> {
  if (await daemonReachable()) return;
  const sock = sockPath();
  // Stale socket: file exists but nothing answers — unlink before spawning.
  if (existsSync(sock)) {
    try {
      unlinkSync(sock);
    } catch { /* ignore */ }
  }
  try {
    mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
  } catch { /* ignore */ }
  // Guard concurrent spawns with an atomic lockfile (O_CREAT|O_EXCL).
  const lockPath = sock + ".lock";
  let lockFd: number | null = null;
  try {
    const { openSync, closeSync, statSync: fstatSync } = await import("node:fs");
    try {
      // Stale lock cleanup: locks older than 10s are considered dead.
      if (existsSync(lockPath)) {
        try {
          const st = fstatSync(lockPath);
          if (Date.now() - st.mtimeMs > 10_000) {
            try {
              unlinkSync(lockPath);
            } catch { /* ignore */ }
          } else {
            // Another process is spawning; wait for the socket then return.
            for (let i = 0; i < 30; i++) {
              await new Promise((r) => setTimeout(r, 100));
              if (await daemonReachable()) return;
            }
            return;
          }
        } catch { /* ignore */ }
      }
      lockFd = openSync(lockPath, "wx", 0o600);
    } catch {
      // Lost the race: another spawner holds the lock; wait for socket.
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (await daemonReachable()) return;
      }
      return;
    }
  } catch { /* ignore */ }
  try {
    const proc = Bun.spawn([process.execPath, fileURLToPath(new URL("./index.ts", import.meta.url)), "__daemon-start", ...(opts.httpPort ? ["--http", String(opts.httpPort)] : [])], {
      stdio: ["ignore", "ignore", "ignore"],
      detached: true,
    });
    proc.unref();
    // Wait up to ~3s for socket.
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (await daemonReachable()) return;
    }
  } finally {
    if (lockFd !== null) {
      try {
        const { closeSync } = await import("node:fs");
        closeSync(lockFd);
      } catch { /* ignore */ }
      try {
        unlinkSync(lockPath);
      } catch { /* ignore */ }
    }
  }
}
