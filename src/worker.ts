// src/worker.ts — secret-free Bun Worker hosting psychoscript.
// NEVER import config/client/cache here: zero secrets in the Worker.
// Communicates with the host strictly via postMessage RPC.
import { Host, Runtime, toBytes } from "psychoscript";

declare const self: {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage: (msg: unknown) => void;
};

type ExecMsg = {
  type: "exec";
  id: string;
  code: string;
  /** Resume a suspended run instead of compiling/running `code`. */
  resumeBytes?: Uint8Array | number[];
  servers?: Record<string, { tools: { name: string; readOnlyHint?: boolean }[]; probed?: boolean }>;
  catalogHash?: string;
  timeoutMs: number;
};

type SuspendMsg = {
  type: "suspend";
  id: string;
  maxBytes?: number;
};

type ToolResultMsg = {
  type: "toolresult";
  id: string;
  reqId: string;
  ok: boolean;
  value?: unknown;
  error?: string;
};

type AnyMsg = ExecMsg | ToolResultMsg;

const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

// Catalog cache: host only sends `servers` when the hash changes.
let cachedServers: Record<string, { tools: { name: string; readOnlyHint?: boolean }[]; probed?: boolean }> = {};
let cachedHash: string | null = null;

// Reused Runtime: one per timeout budget. Globals are made fresh per run
// from currentCtx, so zero shared mutable state leaks between execs.
let sharedRuntime: Runtime | null = null;
let sharedTimeout: number | null = null;
type Ctx = {
  id: string;
  servers: Record<string, { tools: { name: string; readOnlyHint?: boolean }[]; probed?: boolean }>;
  logs: string[];
};

type HostCall = { key: string; signal: AbortSignal };

let currentCtx: Ctx | null = null;

/** The currently running program (if any), so a "suspend" message can pause it mid-await. */
let activeProgram: { id: string; prog: ReturnType<Runtime["program"]> } | null = null;

function rpcCall(payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const reqId = `r_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
  return new Promise<unknown>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("tool call aborted"));
      return;
    }
    let onAbort: (() => void) | null = null;
    const cleanup = () => {
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    };
    onAbort = () => {
      // Detach without leaking: the host drops the reply and the resumed
      // run re-issues the call with the same key (idempotent) or
      // re-attaches to its ticket (durable).
      pending.delete(reqId);
      cleanup();
      reject(new Error("tool call aborted"));
    };
    pending.set(reqId, {
      resolve: (v) => {
        cleanup();
        resolve(v);
      },
      reject: (e) => {
        cleanup();
        reject(e);
      },
    });
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    self.postMessage({ ...payload, reqId });
  });
}

function toolSuggestions(target: string, candidates: string[]): string[] {
  const scored = candidates.map((c) => ({ c, d: editDist(target.toLowerCase(), c.toLowerCase()) }));
  scored.sort((a, b) => a.d - b.d);
  return scored.slice(0, 3).map((s) => s.c);
}

function editDist(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const cur = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return dp[n]!;
}

// Host-native pure mcp.query(rows, spec): declarative aggregation at native
// speed over arrays of objects. Zero eval/regex. ~45 lines.
function hostQuery(rows: unknown, spec: unknown): unknown {
  if (!Array.isArray(rows)) throw Host.fail("InvalidQuery", "mcp.query(rows, spec): rows must be an array");
  const s = (spec ?? {}) as Record<string, unknown>;
  let out = rows as Array<Record<string, unknown>>;
  const where = s["where"];
  if (where && typeof where === "object" && !Array.isArray(where)) {
    const entries = Object.entries(where as Record<string, unknown>);
    if (entries.length > 0) {
      out = out.filter((r) => {
        if (!r || typeof r !== "object") return false;
        for (const [k, v] of entries) {
          if ((r as Record<string, unknown>)[k] !== v) return false;
        }
        return true;
      });
    }
  }
  const groupBy = s["groupBy"];
  const sumField = s["sum"];
  const wantCount = s["count"] === true;
  if (typeof groupBy === "string" && groupBy) {
    const groups = new Map<string, Array<Record<string, unknown>>>();
    for (const r of out) {
      const key = String((r as Record<string, unknown>)[groupBy] ?? "__null__");
      const arr = groups.get(key);
      if (arr) arr.push(r);
      else groups.set(key, [r]);
    }
    let agg = [...groups.entries()].map(([key, items]) => {
      const row: Record<string, unknown> = { [groupBy]: key };
      if (wantCount) row["count"] = items.length;
      if (typeof sumField === "string" && sumField) {
        let sum = 0;
        for (const it of items) {
          const v = Number((it as Record<string, unknown>)[sumField] ?? 0);
          if (Number.isFinite(v)) sum += v;
        }
        row["sum"] = sum;
      }
      return row;
    });
    agg = sortRows(agg, s["sortBy"]);
    if (typeof s["limit"] === "number" && (s["limit"] as number) >= 0) agg = agg.slice(0, s["limit"] as number);
    return agg;
  }
  if (Array.isArray(s["select"])) {
    const fields = (s["select"] as unknown[]).filter((f): f is string => typeof f === "string");
    out = out.map((r) => {
      const o: Record<string, unknown> = {};
      for (const f of fields) o[f] = (r as Record<string, unknown>)[f];
      return o;
    });
  }
  let sorted = sortRows(out, s["sortBy"]);
  if (typeof s["limit"] === "number" && (s["limit"] as number) >= 0) sorted = sorted.slice(0, s["limit"] as number);
  if (typeof sumField === "string" && sumField && !groupBy) {
    let sum = 0;
    for (const it of sorted) {
      const v = Number((it as Record<string, unknown>)[sumField] ?? 0);
      if (Number.isFinite(v)) sum += v;
    }
    return { count: sorted.length, sum };
  }
  return sorted;
}

function sortRows<T extends Record<string, unknown>>(rows: T[], sortBy: unknown): T[] {
  if (typeof sortBy !== "string" || !sortBy) return rows;
  let desc = false;
  let key = sortBy;
  if (key.startsWith("-")) {
    desc = true;
    key = key.slice(1);
  }
  const copy = [...rows];
  copy.sort((a, b) => {
    const av = (a as Record<string, unknown>)[key] as unknown;
    const bv = (b as Record<string, unknown>)[key] as unknown;
    if (typeof av === "number" && typeof bv === "number") return desc ? (bv as number) - (av as number) : (av as number) - (bv as number);
    const as = String(av ?? "");
    const bs = String(bv ?? "");
    return desc ? (bs < as ? -1 : bs > as ? 1 : 0) : (as < bs ? -1 : as > bs ? 1 : 0);
  });
  return copy;
}

function buildNamespace(servers: Record<string, { tools: { name: string; readOnlyHint?: boolean }[]; probed?: boolean }>, id: string, logs: string[]) {
  const serverNames = Object.keys(servers);
  const logFn = (level: string) =>
    Host.fn(
      (args) => {
        const text = args.map((a) => safePrint(a)).join(" ");
        logs.push(`[${level}] ${text}`);
        self.postMessage({ type: "log", id, level, text });
        return undefined;
      },
      { type: "sync" },
    );
  const callTool = (server: string, tool: string, args: unknown, raw: boolean, call?: HostCall, idempotent?: boolean) =>
    rpcCall(
      { type: "toolcall", id, key: call?.key, server, tool, args: args ?? {}, raw, ...(idempotent ? { idempotent: true } : {}) },
      call?.signal,
    );

  // Mutating (non-idempotent) tool call: a durable function whose work keeps
  // running across a suspend. start() mints a host-side ticket in <1ms so
  // program.suspend() never blocks; wait() re-attaches to the same ticket
  // after a resume (even on another worker); cancel() aborts a dead run.
  function durableCall(server: string, tool: string, raw: boolean) {
    return Host.durableFn({
      start: (args, call) => {
        const targs = args[0];
        return rpcCall({ type: "toolstart", id, key: call.key, server, tool, args: targs ?? {}, raw }, call.signal).then(
          (v) => (v ?? {}) as { ticket: string },
        );
      },
      wait: (data, call) =>
        rpcCall({ type: "toolwait", id, key: (data as { ticket: string }).ticket }, call.signal),
      cancel: (data) => {
        void rpcCall({ type: "toolcancel", id, key: (data as { ticket: string }).ticket }).catch(() => {});
      },
    });
  }

  function callHelper(raw: boolean) {
    return Host.durableFn({
      start: (args, call) => {
        const server = args[0] as string;
        const tool = args[1] as string;
        const targs = args[2];
        const real = resolveServer(server, serverNames);
        if (!real) {
          throw Host.fail("UnknownServer", `Unknown MCP server "${server}"${suggest(serverNames, server)}`, toolSuggestions(server, serverNames));
        }
        return rpcCall({ type: "toolstart", id, key: call.key, server: real, tool, args: targs ?? {}, raw }, call.signal).then(
          (v) => (v ?? {}) as { ticket: string },
        );
      },
      wait: (data, call) =>
        rpcCall({ type: "toolwait", id, key: (data as { ticket: string }).ticket }, call.signal),
      cancel: (data) => {
        void rpcCall({ type: "toolcancel", id, key: (data as { ticket: string }).ticket }).catch(() => {});
      },
    });
  }

  const queryFn = Host.fn(
    (args) => {
      try {
        return hostQuery(args[0], args[1]);
      } catch (e) {
        throw Host.fail("InvalidQuery", e instanceof Error ? e.message : String(e));
      }
    },
    { type: "sync" },
  );

  const mcpNamespace = Host.namespace({
    keys: (path: ReadonlyArray<string>) => {
      if (path.length === 0) return [...serverNames, "call", "raw", "list", "schema", "attach", "query", "refresh"];
      if (path.length === 1) {
        const s = path[0]!;
        if (servers[s]) return servers[s]!.tools.map((t) => t.name);
        if (["call", "raw", "list", "schema", "attach", "query", "refresh"].includes(s)) return [];
      }
      return [];
    },
    resolve: (path: ReadonlyArray<string>) => {
      if (path.length === 0) return Host.missing("mcp: empty path", [], "MissingServer");
      const head = path[0]!;
      // Reserved helpers.
      if (head === "call" && path.length === 2 && path[1] === "__fn") return callHelper(false);
      if (head === "call" && path.length === 1) return callHelper(false);
      if (head === "raw" && path.length === 1) return callHelper(true);
      if (head === "query" && path.length === 1) return queryFn;
      if (head === "list" && path.length === 1) {
        return Host.fn(
          (args, call) => rpcCall({ type: "listcall", id, key: (call as HostCall | undefined)?.key, server: args[0] as string | undefined }, (call as HostCall | undefined)?.signal),
          { type: "async", idempotent: true },
        );
      }
      if (head === "schema" && path.length === 1) {
        return Host.fn(
          (args, call) => rpcCall({ type: "schemacall", id, key: (call as HostCall | undefined)?.key, server: args[0] as string | undefined, tool: args[1] as string | undefined }, (call as HostCall | undefined)?.signal),
          { type: "async", idempotent: true },
        );
      }
      if (head === "attach" && path.length === 1) {
        return Host.fn(
          (args, call) => rpcCall({ type: "attachcall", id, key: (call as HostCall | undefined)?.key, base64: args[0] as string, mimeType: (args[1] as string) ?? "application/octet-stream" }),
          { type: "async" },
        );
      }
      if (head === "refresh" && path.length === 1) {
        return Host.fn(
          (args, call) => rpcCall({ type: "refreshcall", id, key: (call as HostCall | undefined)?.key, server: args[0] as string | undefined }, (call as HostCall | undefined)?.signal),
          { type: "async", idempotent: true },
        );
      }
      // server.tool
      if (path.length === 1) {
        const real = resolveServer(head, serverNames);
        if (!real) {
          return Host.missing(
            `Unknown MCP server "${head}"${suggest(serverNames, head)}`,
            toolSuggestions(head, serverNames),
            "UnknownServer",
          );
        }
        return Host.missing(`mcp.${head} is a server namespace; call mcp.${head}.<tool>(args)`, servers[real]!.tools.map((t) => t.name), "ServerNamespace");
      }
      if (path.length === 2) {
        const real = resolveServer(head, serverNames);
        if (!real) {
          return Host.missing(
            `Unknown MCP server "${head}"${suggest(serverNames, head)}`,
            toolSuggestions(head, serverNames),
            "UnknownServer",
          );
        }
        // Unprobed (lazy) server: never reject here; the durable call passes
        // through to host callTool, which lazily connects and returns real
        // suggestions.
        if (servers[real]!.probed === false) {
          return durableCall(real, path[1]!, false);
        }
        const tool = path[1]!;
        const def = servers[real]!.tools.find((t) => t.name === tool);
        if (!def) {
          const names = servers[real]!.tools.map((t) => t.name);
          return Host.missing(
            `Unknown tool "${tool}" on server "${real}"${suggest(names, tool)}`,
            toolSuggestions(tool, names),
            "UnknownTool",
          );
        }
        // Read-only tools are safe to run twice (suspend/resume + retries):
        // mark them idempotent and forward that in the RPC payload.
        const idempotent = def.readOnlyHint === true;
        if (idempotent) {
          return Host.fn((args, call) => callTool(real, tool, args[0], false, call as HostCall | undefined, true), {
            type: "async",
            idempotent: true as const,
          });
        }
        return durableCall(real, tool, false);
      }
      return Host.missing(`Invalid mcp path "${path.join(".")}"`, [], "InvalidPath");
    },
  });
  return { mcpNamespace, logFn };
}

function getRuntime(timeoutMs: number): Runtime {
  const norm = timeoutMs > 0 ? timeoutMs : 0;
  if (sharedRuntime && sharedTimeout === norm) return sharedRuntime;
  sharedRuntime = Runtime.make({
    globals: () => {
      const ctx = currentCtx;
      if (!ctx) return { mcp: Host.missing("no ctx", [], "NoCtx"), console: { log: () => undefined } } as unknown as Record<string, unknown>;
      const { mcpNamespace, logFn } = buildNamespace(ctx.servers, ctx.id, ctx.logs);
      return {
        mcp: mcpNamespace,
        console: { log: logFn("log"), warn: logFn("warn"), error: logFn("error") },
      };
    },
    limits: { timeoutMs: norm > 0 ? norm : undefined, maxOutputBytes: 256 * 1024 },
    // Program functions crossing into tool args fail the call; program
    // promises in args are awaited first (their values cross instead).
    translate: { functions: "error", promises: "await" },
  });
  sharedTimeout = norm;
  return sharedRuntime;
}

async function runExec(msg: ExecMsg): Promise<void> {
  if (msg.servers !== undefined) {
    cachedServers = msg.servers;
    cachedHash = msg.catalogHash ?? null;
  }
  const servers = cachedServers;
  const { id, code, timeoutMs } = msg;
  const logs: string[] = [];
  currentCtx = { id, servers, logs };
  const runtime = getRuntime(timeoutMs);

  let prog: ReturnType<Runtime["program"]>;
  try {
    prog =
      msg.resumeBytes !== undefined
        ? runtime.resume(msg.resumeBytes instanceof Uint8Array ? msg.resumeBytes : new Uint8Array(msg.resumeBytes))
        : runtime.program(code);
  } catch (e) {
    self.postMessage({
      type: "result",
      id,
      ok: false,
      error: { kind: "ResumeFailure", message: e instanceof Error ? e.message : String(e) },
      logs,
    });
    currentCtx = null;
    return;
  }
  activeProgram = { id, prog };
  // Guarded so run() and suspend() never double-post.
  let posted = false;
  try {
    const outcome = await prog.run();
    if (posted) return;
    posted = true;
    if (outcome.ok === true) {
      self.postMessage({ type: "result", id, ok: true, value: outcome.value, logs });
    } else if (outcome.ok === false) {
      self.postMessage({ type: "result", id, ok: false, error: outcome.error, logs });
    } else {
      const bytes = toBytes(outcome.state);
      self.postMessage({ type: "suspended", id, snapshot: bytes, logs });
    }
  } catch (e) {
    if (!posted) {
      posted = true;
      self.postMessage({
        type: "result",
        id,
        ok: false,
        error: { kind: "ExecutionFailure", message: e instanceof Error ? e.message : String(e) },
        logs,
      });
    }
  } finally {
    if (activeProgram?.id === id) activeProgram = null;
    currentCtx = null;
  }
}

function resolveServer(name: string, servers: string[]): string | null {
  if (servers.includes(name)) return name;
  const alias = name.replace(/[^A-Za-z0-9_$]/g, "_");
  for (const s of servers) {
    if (s.replace(/[^A-Za-z0-9_$]/g, "_") === name || s.replace(/[^A-Za-z0-9_$]/g, "_") === alias) return s;
  }
  return null;
}

function suggest(candidates: string[], target: string): string {
  const s = toolSuggestions(target, candidates);
  return s.length ? ` (did you mean: ${s.join(", ")})?` : "";
}

function safePrint(v: unknown): string {
  try {
    if (typeof v === "string") return v;
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as AnyMsg | SuspendMsg | Record<string, unknown>;
  if (!msg || typeof msg !== "object") return;
  if ((msg as { type: string }).type === "exec") {
    void runExec(msg as ExecMsg);
    return;
  }
  if ((msg as { type: string }).type === "suspend") {
    const m = msg as SuspendMsg;
    const a = activeProgram;
    if (a && a.id === m.id) {
      // run() resolves with the same Suspended and posts it; here we only
      // report failures without crashing the run.
      void a.prog.suspend(m.maxBytes !== undefined ? { maxBytes: m.maxBytes } : undefined).then(
        () => {},
        (e: unknown) => {
          self.postMessage({
            type: "suspend_error",
            id: m.id,
            message: e instanceof Error ? e.message : String(e),
            running: e instanceof Runtime.SuspendError ? e.running : [],
          });
        },
      );
    }
    return;
  }
  if ((msg as { type: string }).type === "toolresult") {
    const m = msg as ToolResultMsg;
    const p = pending.get(m.reqId);
    if (!p) return;
    pending.delete(m.reqId);
    if (m.ok) p.resolve(m.value);
    else p.reject(new Error(m.error ?? "tool call failed"));
    return;
  }
};
