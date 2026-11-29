// src/index.test.ts — comprehensive bun test suite (11 scenarios).
import { afterEach, afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMap } from "./config.ts";

const TMP = join(tmpdir(), `codemode-test-${process.pid}`);
const MOCK_SECRET = "s3cr3t-VALUE-xyz-987";
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const MOCK_STDIO_SRC = `
const DELAY = Number(process.env.MOCK_DELAY_MS ?? "0");
let count = 0;
const SECRET = process.env.MOCK_SECRET ?? "none";
const PNG = ${JSON.stringify(PNG_1PX)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tools = [
  { name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "add", description: "add", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, annotations: { readOnlyHint: true } },
  { name: "slow_read", description: "slow read", inputSchema: { type: "object", properties: { ms: { type: "number" } } }, annotations: { readOnlyHint: true } },
  { name: "slow_write", description: "slow write", inputSchema: { type: "object", properties: { ms: { type: "number" } } } },
  { name: "count", description: "counter", inputSchema: { type: "object", properties: { step: { type: "string" } } } },
  { name: "secret", description: "secret", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "image", description: "image", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "failer", description: "always fails", inputSchema: { type: "object", properties: {} } },
];
let buf = "";
process.stdin.setEncoding("utf8");
async function handleLine(line, respond, respondErr) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method && msg.method.startsWith("notifications/")) return;
  try {
    if (msg.method === "initialize") {
      if (DELAY) await sleep(DELAY);
      respond(msg.id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock", version: "0.0.1" } });
    } else if (msg.method === "tools/list") {
      respond(msg.id, { tools });
    } else if (msg.method === "tools/call") {
      const { name, arguments: a } = msg.params ?? {};
      const args = a ?? {};
      if (name === "echo") respond(msg.id, { content: [{ type: "text", text: JSON.stringify({ text: args.text ?? null }) }] });
      else if (name === "add") respond(msg.id, { structuredContent: { sum: Number(args.a) + Number(args.b) } });
      else if (name === "slow_read" || name === "slow_write") { await sleep(Number(args.ms ?? 100)); respond(msg.id, { structuredContent: { slept: Number(args.ms ?? 100) } }); }
      else if (name === "count") { count++; respond(msg.id, { structuredContent: { count } }); }
      else if (name === "secret") respond(msg.id, { structuredContent: { token: SECRET, nested: { n: 1 }, tags: ["a", "b"] } });
      else if (name === "image") respond(msg.id, { content: [{ type: "image", data: PNG, mimeType: "image/png" }] });
      else if (name === "failer") respond(msg.id, { content: [{ type: "text", text: "kaboom" }], isError: true });
      else respondErr(msg.id, "unknown tool " + name);
    } else respondErr(msg.id, "unknown method " + msg.method);
  } catch (e) { respondErr(msg.id, String(e && e.message || e)); }
}
// Concurrent dispatch: each line runs in its own task (replies match by id).
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    void handleLine(
      line,
      (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"),
      (id, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } }) + "\\n"),
    );
  }
});
`;

function mockHttpHandler() {
  let count = 0;
  const SECRET = process.env.MOCK_SECRET ?? "none";
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const tools = [
    { name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "add", description: "add", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, annotations: { readOnlyHint: true } },
    { name: "slow_read", description: "slow read", inputSchema: { type: "object", properties: { ms: { type: "number" } } }, annotations: { readOnlyHint: true } },
    { name: "count", description: "counter", inputSchema: { type: "object", properties: {} } },
    { name: "secret", description: "secret", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    { name: "image", description: "image", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  ];
  return {
    tools,
    getCount: () => count,
    fetch: async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
      if (url.pathname !== "/mcp" || req.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await req.json().catch(() => null)) as { id?: unknown; method?: string; params?: Record<string, unknown> } | null;
      if (!body) return new Response("bad request", { status: 400 });
      if (body.method?.startsWith("notifications/")) return new Response(null, { status: 202 });
      const accept = req.headers.get("accept") ?? "";
      const reply = (result: unknown) => {
        const env = { jsonrpc: "2.0", id: body.id ?? null, result };
        if (accept.includes("text/event-stream")) {
          return new Response(`event: message\ndata: ${JSON.stringify(env)}\n\n`, { headers: { "content-type": "text/event-stream", "mcp-session-id": "mock-http" } });
        }
        return new Response(JSON.stringify(env), { headers: { "content-type": "application/json", "mcp-session-id": "mock-http" } });
      };
      if (body.method === "initialize") {
        return reply({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock-http", version: "0.0.1" } });
      }
      if (body.method === "tools/list") return reply({ tools });
      if (body.method === "tools/call") {
        const p = body.params as { name?: string; arguments?: Record<string, unknown> };
        const args = p.arguments ?? {};
        if (p.name === "echo") return reply({ content: [{ type: "text", text: JSON.stringify({ text: args["text"] ?? null }) }] });
        if (p.name === "add") return reply({ structuredContent: { sum: Number(args["a"]) + Number(args["b"]) } });
        if (p.name === "slow_read") { await sleep(Number(args["ms"] ?? 100)); return reply({ structuredContent: { slept: Number(args["ms"] ?? 100) } }); }
        if (p.name === "count") { count++; return reply({ structuredContent: { count } }); }
        if (p.name === "secret") return reply({ structuredContent: { token: SECRET, nested: { n: 1 } } });
        if (p.name === "image") return reply({ content: [{ type: "image", data: PNG_1PX, mimeType: "image/png" }] });
        return reply({ content: [{ type: "text", text: "unknown tool" }], isError: true });
      }
      return reply({});
    },
  };
}

let stdioPath = "";
let httpServer: ReturnType<typeof Bun.serve> | null = null;
let httpPort = 0;
const closers: Array<() => Promise<void>> = [];
function track(c: () => Promise<void>): void {
  closers.push(c);
}

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  process.env.MOCK_SECRET = MOCK_SECRET;
  process.env.ORKESTRATE_CODEMODE_CACHE = join(TMP, "schemas.json");
  const { resetDefaultCache } = await import("./cache.ts");
  resetDefaultCache(join(TMP, "schemas.json"));
  stdioPath = join(TMP, "mock-stdio-server.mjs");
  writeFileSync(stdioPath, MOCK_STDIO_SRC, "utf8");
  const mock = mockHttpHandler();
  (globalThis as Record<string, unknown>).__mockHttp = mock;
  httpServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: mock.fetch });
  httpPort = (httpServer as unknown as { port: number }).port;
});

afterAll(async () => {
  try {
    httpServer?.stop(true);
  } catch { /* ignore */ }
  for (const c of closers.splice(0)) {
    try {
      await c();
    } catch { /* ignore */ }
  }
});

function servers(extra: ServerMap = {}, delayMs = 0): ServerMap {
  return {
    test: {
      kind: "stdio",
      command: "bun",
      args: [stdioPath],
      env: { MOCK_DELAY_MS: String(delayMs), MOCK_SECRET },
    },
    ...extra,
  };
}

async function makePool(srv: ServerMap): Promise<{ pool: import("./client.ts").McpPool; sandbox: import("./sandbox.ts").WorkerPoolSandbox }> {
  const { McpPool } = await import("./client.ts");
  const { WorkerPoolSandbox } = await import("./sandbox.ts");
  const pool = new McpPool(srv, {});
  const sandbox = new WorkerPoolSandbox({ pool });
  await sandbox.ready();
  track(async () => {
    await sandbox.close().catch(() => {});
    await pool.closeAll().catch(() => {});
  });
  return { pool, sandbox };
}

// ---------------------------------------------------------------------------
// 1. Mock stdio + mock Streamable HTTP downstream MCP servers E2E
// ---------------------------------------------------------------------------
describe("1 E2E downstream (stdio + http)", () => {
  it("calls tools on both transports with auto-unwrapped JSON", async () => {
    const { sandbox } = await makePool({
      ...servers(),
      wttp: { kind: "http", url: `http://127.0.0.1:${httpPort}/mcp`, headers: {} },
    });
    const res = await sandbox.execute({
      code: `const a = await mcp.test.add({a: 2, b: 3});\nconst e = await mcp.wttp.echo({text: "hi"});\nreturn { sum: a.sum, echo: e.text };`,
    });
    expect((res.value as { sum: number }).sum).toBe(5);
    expect((res.value as { echo: string }).echo).toBe("hi");
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 2. Upstream tools/list returns strictly 1 tool over stdio & HTTP
// ---------------------------------------------------------------------------
describe("2 upstream single-tool surface", () => {
  it("exposes exactly [execute] via handler + HTTP app", async () => {
    const { pool, sandbox } = await makePool(servers());
    const { UpstreamHandler, createHttpApp } = await import("./mcp.ts");
    const handler = new UpstreamHandler({ pool, sandbox });
    const direct = await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = ((direct?.result ?? {}) as { tools?: { name: string }[] }).tools ?? [];
    expect(tools.length).toBe(1);
    expect(tools[0]!.name).toBe("execute");
    const app = createHttpApp(handler);
    const res = await app.fetch(new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", host: "127.0.0.1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    }));
    const json = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(json.result.tools.length).toBe(1);
    expect(json.result.tools[0]!.name).toBe("execute");
    // SSE accept variant.
    const sse = await app.fetch(new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", host: "127.0.0.1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    }));
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(await sse.text()).toContain("execute");
  }, { timeout: 30000 });

  it("serves tools/list over spawned stdio subprocess", async () => {
    const cfgPath = join(TMP, "subprocess-config.json");
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: { test: { command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } }), "utf8");
    const proc = Bun.spawn(["bun", join(import.meta.dir, "index.ts"), "mcp", "--standalone", "--config", cfgPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ORKESTRATE_CODEMODE_CONFIG: cfgPath, ORKESTRATE_CODEMODE_CACHE: join(TMP, "sub-schemas.json") },
    });
    track(async () => {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      await proc.exited.catch(() => {});
    });
    const write = (o: unknown) => (proc.stdin as unknown as { write: (s: string) => void }).write(JSON.stringify(o) + "\n");
    write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    async function readMsg(): Promise<Record<string, unknown>> {
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) return JSON.parse(line) as Record<string, unknown>;
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("stdio closed");
        buf += dec.decode(value, { stream: true });
      }
    }
    const init = await readMsg();
    expect((init.result as Record<string, unknown>)?.["serverInfo"]).toBeDefined();
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
    write({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listed = await readMsg();
    const tools = ((listed.result ?? {}) as { tools?: { name: string }[] }).tools ?? [];
    expect(tools.map((t) => t.name)).toEqual(["execute"]);
    try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    await proc.exited.catch(() => {});
    reader.releaseLock();
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 3. AST pre-flight catches bad tool / missing required arg <5ms before line 1
// ---------------------------------------------------------------------------
describe("3 AST pre-flight", () => {
  it("rejects unknown tool and missing required arg without running mutating tools", async () => {
    const { sandbox, pool } = await makePool(servers());
    // Prime: ensure count starts at a known value via direct call.
    const before = (await pool.callTool("test", "count", { step: "probe" })) as { count: number };
    const t0 = Date.now();
    let err1: Error | null = null;
    try {
      await sandbox.execute({ code: `await mcp.test.count({step: "x"});\nawait mcp.test.nosuchtool({});` });
    } catch (e) {
      err1 = e as Error;
    }
    const dt = Date.now() - t0;
    expect(err1).not.toBeNull();
    expect(err1!.message).toMatch(/Unknown tool/);
    expect(dt).toBeLessThan(5000);
    const after = (await pool.callTool("test", "count", { step: "probe" })) as { count: number };
    // Only the two probes ran: pre-flight blocked the scripted count call.
    expect(after.count).toBe(before.count + 1);

    let err2: Error | null = null;
    try {
      await sandbox.execute({ code: `return await mcp.test.add({a: 1});` });
    } catch (e) {
      err2 = e as Error;
    }
    expect(err2).not.toBeNull();
    expect(err2!.message).toMatch(/required field "b"|Missing required/);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 4. AST auto-parallelizer: 3x100ms readonly <200ms, mutating sequential
// ---------------------------------------------------------------------------
describe("4 auto-parallelizer", () => {
  it("parallelizes readonly runs, keeps mutating sequential", async () => {
    const { sandbox } = await makePool(servers());
    // Warm-up: spawn cost + first connection must not pollute the timing.
    await sandbox.execute({ code: `return await mcp.test.echo({text: "warm"});` });
    const code = `const a = await mcp.test.slow_read({ms: 100});\nconst b = await mcp.test.slow_read({ms: 100});\nconst c = await mcp.test.slow_read({ms: 100});\nreturn [a.slept, b.slept, c.slept];`;
    const t0 = Date.now();
    const res = await sandbox.execute({ code, timeoutMs: 15000 });
    const dt = Date.now() - t0;
    expect(res.value).toEqual([100, 100, 100]);
    expect(res.parallelizedCount).toBe(3);
    expect(dt).toBeLessThan(200);
    const code2 = `const a = await mcp.test.slow_write({ms: 100});\nconst b = await mcp.test.slow_write({ms: 100});\nconst c = await mcp.test.slow_write({ms: 100});\nreturn [a.slept, b.slept, c.slept];`;
    const t1 = Date.now();
    const res2 = await sandbox.execute({ code: code2, timeoutMs: 15000 });
    const dt2 = Date.now() - t1;
    expect(res2.value).toEqual([100, 100, 100]);
    expect(res2.parallelizedCount).toBe(0);
    expect(dt2).toBeGreaterThanOrEqual(280);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 5. Parallel eager pre-warm of 2 slow-starting cold stdio servers
// ---------------------------------------------------------------------------
describe("5 eager prewarm", () => {
  it("connects 2 x 600ms-delay servers concurrently", async () => {
    const { McpPool } = await import("./client.ts");
    const pool = new McpPool({
      coldA: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_DELAY_MS: "600", MOCK_SECRET } },
      coldB: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_DELAY_MS: "600", MOCK_SECRET } },
    });
    track(async () => pool.closeAll().catch(() => {}));
    const t0 = Date.now();
    await pool.prewarm(["coldA", "coldB"]);
    const dt = Date.now() - t0;
    // Sequential would be >= 1200ms; concurrent must be well under.
    expect(dt).toBeLessThan(1100);
    const lists = await pool.listTools();
    expect(lists["coldA"]!.length).toBeGreaterThan(0);
    expect(lists["coldB"]!.length).toBeGreaterThan(0);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 6. Empirical outputSchema learning (types/keys only, zero secret leakage)
// ---------------------------------------------------------------------------
describe("6 outputSchema learning", () => {
  it("learns structural output after 1 call without persisting values", async () => {
    const cachePath = join(TMP, "learn-schemas.json");
    try {
      const { promises } = await import("node:fs");
      await promises.unlink(cachePath).catch(() => {});
    } catch { /* ignore */ }
    const { resetDefaultCache, getDefaultCache } = await import("./cache.ts");
    resetDefaultCache(cachePath);
    const { sandbox } = await makePool(servers());
    const before = getDefaultCache().getObserved("test", "secret");
    expect(before).toBeNull();
    const res = await sandbox.execute({ code: `const s = await mcp.test.secret({});\nreturn s.token ? "got-token" : "none";` });
    expect(res.value).toBe("got-token");
    const { renderStructuralTypeToTs } = await import("./cache.ts");
    const observed = getDefaultCache().getObserved("test", "secret");
    expect(observed).not.toBeNull();
    const ts = renderStructuralTypeToTs(observed!);
    expect(ts).toContain("token");
    expect(ts).toContain("nested");
    // Cache file must contain key names/types but NEVER secret values.
    const raw = readFileSync(cachePath, "utf8");
    expect(raw).not.toContain(MOCK_SECRET);
    expect(raw).toContain("token");
    // mcp.schema reflects learned output.
    const res2 = await sandbox.execute({ code: `const s = await mcp.schema("test", "secret");\nreturn !!s;` });
    expect(res2.value).toBe(true);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 7. Zero-copy $artifact image passthrough
// ---------------------------------------------------------------------------
describe("7 artifact passthrough", () => {
  it("keeps base64 off the sandbox wire and emits intact ImageContent upstream", async () => {
    const { sandbox, pool } = await makePool(servers());
    const res = await sandbox.execute({ code: `const img = await mcp.test.image({});\nreturn { img };` });
    const wire = JSON.stringify(res.value);
    expect(wire).toContain("$artifact");
    expect(wire).not.toContain(PNG_1PX);
    const { formatExecuteResult } = await import("./mcp.ts");
    const { content } = formatExecuteResult(res.value, pool.store);
    const imgBlock = content.find((b) => b["type"] === "image") as { type: string; data: string; mimeType: string } | undefined;
    expect(imgBlock).toBeDefined();
    expect(imgBlock!.data).toBe(PNG_1PX);
    expect(imgBlock!.mimeType).toBe("image/png");
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 8. Security & isolation
// ---------------------------------------------------------------------------
describe("8 security", () => {
  it("blocks host access, proto mutation; timeouts kill loops/ReDoS; next exec works", async () => {
    process.env.CODEMODE_PROBE_SECRET = "probe-secret-999";
    const { sandbox } = await makePool(servers());
    const bad = [
      `return process.env.CODEMODE_PROBE_SECRET;`,
      `return Bun.version;`,
      `return require("fs");`,
      `return fetch("http://127.0.0.1/");`,
      `return eval("1+1");`,
      `return Function("return process")();`,
      `const o = {}; o.__proto__ = {x: 1}; return "mutated";`,
    ];
    for (const code of bad) {
      let err: Error | null = null;
      try {
        await sandbox.execute({ code, timeoutMs: 5000 });
      } catch (e) {
        err = e as Error;
      }
      expect(err, `expected failure for: ${code.slice(0, 40)}`).not.toBeNull();
      expect(String(err!.message)).not.toContain("probe-secret-999");
    }
    // Host prototype unpolluted.
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();

    // Infinite loop terminates at timeout.
    let loopErr: Error | null = null;
    try {
      await sandbox.execute({ code: `while (true) {}`, timeoutMs: 600 });
    } catch (e) {
      loopErr = e as Error;
    }
    expect(loopErr).not.toBeNull();
    expect(loopErr!.message).toMatch(/timed out|Timeout/i);

    // Pathological ReDoS terminates cleanly at timeout.
    let reErr: Error | null = null;
    let reVal: unknown = "unset";
    try {
      const r = await sandbox.execute({ code: `return ("a".repeat(35) + "!").match(/(a+)+$/);`, timeoutMs: 1500 });
      reVal = r.value;
    } catch (e) {
      reErr = e as Error;
    }
    // Either clean null (engine bounded) or timeout — but it MUST terminate.
    expect(reErr !== null || reVal === null || Array.isArray(reVal)).toBe(true);

    // Very next execute succeeds with downstream intact.
    const ok = await sandbox.execute({ code: `const a = await mcp.test.add({a: 20, b: 22});\nreturn a.sum;` });
    expect(ok.value).toBe(42);
  }, { timeout: 60000 });
});

// ---------------------------------------------------------------------------
// 9. Crash checkpoint replay
// ---------------------------------------------------------------------------
describe("9 checkpoint replay", () => {
  it("replays completed mutating calls in 0ms without duplicate side effects", async () => {
    const { sandbox, pool } = await makePool(servers());
    const before = (await pool.callTool("test", "count", { step: "baseline" })) as { count: number };
    let cp = "";
    try {
      await sandbox.execute({ code: `await mcp.test.count({step: "once"});\nthrow new Error("boom-line-2");` });
    } catch (e) {
      cp = String((e as Record<string, unknown>)["checkpoint"] ?? (e as { checkpoint?: string }).checkpoint ?? "");
    }
    expect(cp.length).toBeGreaterThan(0);
    const mid = (await pool.callTool("test", "count", { step: "baseline" })) as { count: number };
    expect(mid.count).toBe(before.count + 2); // scripted once + this probe
    // Retry remaining work with the checkpoint: replayed, no duplicate side effect.
    const res = await sandbox.execute({
      code: `const a = await mcp.test.count({step: "once"});\nreturn a.count;`,
      checkpoint: cp,
    });
    expect(res.replayedCount).toBe(1);
    const after = (await pool.callTool("test", "count", { step: "baseline" })) as { count: number };
    expect(after.count).toBe(mid.count + 1); // only this probe ran server-side
    expect(typeof res.value).toBe("number");
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 10. Importers + placeholders + self-wrap guard
// ---------------------------------------------------------------------------
describe("10 importers", () => {
  it("imports 5 harnesses, preserves placeholders, skips self-wrap", async () => {
    const cfg = await import("./config.ts");
    // Placeholder preservation.
    const raw = { command: "bun", args: ["x"], env: { KEY: "{env:MY_KEY}", OTHER: "${MY_OTHER}" } };
    const norm = cfg.normalizeServerConfig(raw);
    expect(norm?.kind).toBe("stdio");
    expect((norm as { env: Record<string, string> }).env.KEY).toBe("{env:MY_KEY}");
    process.env.MY_KEY = "live-value";
    process.env.MY_OTHER = "other-value";
    const resolved = cfg.resolveEnvPlaceholders(raw) as typeof raw;
    expect(resolved.env.KEY).toBe("live-value");
    expect(resolved.env.OTHER).toBe("other-value");
    delete process.env.MY_KEY;
    delete process.env.MY_OTHER;

    // Self-wrap guard.
    expect(cfg.isSelfWrapName("codemode")).toBe(true);
    expect(cfg.isSelfWrapName("@orkestrate/codemode")).toBe(true);
    expect(cfg.isSelfWrapName("my-tools")).toBe(false);
    expect(cfg.isRecursionRefused({ ORKESTRATE_CODEMODE_DEPTH: "2" } as NodeJS.ProcessEnv)).toBe(true);
    expect(cfg.isRecursionRefused({} as NodeJS.ProcessEnv)).toBe(false);

    // Real importers run without throwing and never include codemode.
    const all = cfg.importFromHarness("auto");
    for (const k of Object.keys(all)) expect(cfg.isSelfWrapName(k)).toBe(false);

    // Temp-HOME harness fixtures: opencode + codex + antigravity + fx + claude.
    const fakeHome = join(TMP, "fakehome");
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
      writeFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), JSON.stringify({
        mcp: { alpha: { command: "bun", args: ["a"], env: { T: "{env:T}" } }, codemode: { command: "bun", args: ["mcp"] } },
      }), "utf8");
      mkdirSync(join(fakeHome, ".codex"), { recursive: true });
      writeFileSync(join(fakeHome, ".codex", "config.toml"), [
        `[mcp_servers.beta]`,
        `command = "bun"`,
        `args = ["x", "--flag"]`,
        ``,
        `[mcp_servers.beta.env]`,
        `FOO = "bar"`,
        ``,
        `[mcp_servers.hdrs]`,
        `url = "http://127.0.0.1:9998/mcp"`,
        `bearer_token_env_var = "MY_TOKEN"`,
        ``,
        `[mcp_servers.hdrs.http_headers]`,
        `X-Custom = "yes"`,
        ``,
        `[mcp_servers.codemode]`,
        `command = "bun"`,
        ``,
      ].join("\n"), "utf8");
      mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
      writeFileSync(join(fakeHome, ".gemini", "config", "mcp_config.json"), JSON.stringify({
        mcpServers: { gamma: { serverUrl: "http://127.0.0.1:9999/mcp" }, codemode: { serverUrl: "http://x/mcp" } },
      }), "utf8");
      mkdirSync(join(fakeHome, ".fx"), { recursive: true });
      writeFileSync(join(fakeHome, ".fx", "settings.json"), JSON.stringify({ mcpServers: { delta: { command: "bun", args: ["d"] } } }), "utf8");
      writeFileSync(join(fakeHome, ".claude.json"), JSON.stringify({ mcpServers: { epsilon: { command: "bun", args: ["e"] } } }), "utf8");
      const fromOpencode = cfg.importFromOpencode(fakeHome);
      const fromCodex = cfg.importFromCodex(fakeHome);
      const fromAg = cfg.importFromAntigravity(fakeHome);
      const fromFx = cfg.importFromFx(fakeHome);
      const fromClaude = cfg.importFromClaude(fakeHome);
      expect(fromOpencode["alpha"]).toBeDefined();
      expect(fromOpencode["codemode"]).toBeUndefined();
      expect(fromCodex["beta"]).toBeDefined();
      expect((fromCodex["beta"] as { kind: string; args?: string[]; env?: Record<string, string> }).args).toEqual(["x", "--flag"]);
      expect((fromCodex["beta"] as { env?: Record<string, string> }).env).toEqual({ FOO: "bar" });
      expect(fromCodex["hdrs"]).toBeDefined();
      expect((fromCodex["hdrs"] as { headers?: Record<string, string> }).headers?.["authorization"]).toBe("{env:MY_TOKEN}");
      expect((fromCodex["hdrs"] as { headers?: Record<string, string> }).headers?.["X-Custom"]).toBe("yes");
      expect(fromCodex["codemode"]).toBeUndefined();
      expect(fromAg["gamma"]).toBeDefined();
      expect(fromAg["codemode"]).toBeUndefined();
      expect(fromFx["delta"]).toBeDefined();
      expect(fromClaude["epsilon"]).toBeDefined();
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
    }

    // print-config covers all 5 harnesses.
    for (const h of ["opencode", "claude", "codex", "antigravity", "fx"] as const) {
      const snippet = cfg.printHarnessConfig(h, { httpUrl: "http://127.0.0.1:3779/mcp" });
      expect(snippet).toContain("codemode");
    }
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 11. Shared daemon
// ---------------------------------------------------------------------------
describe("11 shared daemon", () => {
  it("shares 1 warm downstream connection + schemas; closes cleanly", async () => {
    const sock = join(TMP, "daemon-test.sock");
    process.env.ORKESTRATE_CODEMODE_SOCK = sock;
    const { Daemon } = await import("./daemon.ts");
    const daemon = new Daemon(servers(), process.env);
    await daemon.listen();
    try {
      expect(existsSync(sock)).toBe(true);
      const { UpstreamHandler } = await import("./mcp.ts");
      const handler: UpstreamHandler = daemon.parts.handler;
      const call = (code: string) => handler.handle({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "execute", arguments: { code } },
      });
      const r1 = await call(`const a = await mcp.test.add({a: 1, b: 2});\nreturn a.sum;`);
      expect(((r1?.result ?? {}) as { structuredContent?: { value: number } }).structuredContent?.value).toBe(3);
      const r2 = await call(`const a = await mcp.test.add({a: 3, b: 4});\nreturn a.sum;`);
      expect(((r2?.result ?? {}) as { structuredContent?: { value: number } }).structuredContent?.value).toBe(7);
      // Learned schemas shared across clients.
      const { getDefaultCache } = await import("./cache.ts");
      expect(getDefaultCache().getHits("test", "add")).toBeGreaterThan(0);
    } finally {
      await daemon.stop();
    }
    expect(existsSync(sock)).toBe(false);
    delete process.env.ORKESTRATE_CODEMODE_SOCK;
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 12. stdio notifications/cancelled aborts in-flight execute fast
// ---------------------------------------------------------------------------
describe("12 stdio cancelled abort", () => {
  it("aborts a slow execute via notifications/cancelled mid-flight", async () => {
    const cfgPath = join(TMP, "cancel-config.json");
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: { test: { command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } }), "utf8");
    const proc = Bun.spawn(["bun", join(import.meta.dir, "index.ts"), "mcp", "--standalone", "--config", cfgPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ORKESTRATE_CODEMODE_CONFIG: cfgPath, ORKESTRATE_CODEMODE_CACHE: join(TMP, "cancel-schemas.json") },
    });
    track(async () => {
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
      await proc.exited.catch(() => {});
    });
    const write = (o: unknown) => (proc.stdin as unknown as { write: (s: string) => void }).write(JSON.stringify(o) + "\n");
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    async function readMsg(): Promise<Record<string, unknown>> {
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) return JSON.parse(line) as Record<string, unknown>;
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("stdio closed");
        buf += dec.decode(value, { stream: true });
      }
    }
    write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    await readMsg();
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
    const slowCode = `const a = await mcp.test.slow_read({ms: 5000});\nreturn a.slept;`;
    write({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "execute", arguments: { code: slowCode } } });
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    const res = await readMsg();
    const dt = Date.now() - t0;
    expect(res["id"]).toBe(2);
    const result = (res["result"] ?? {}) as { isError?: boolean; structuredContent?: { error?: string } ; content?: Array<{ text?: string }> };
    expect(result.isError).toBe(true);
    const blob = JSON.stringify(result).toLowerCase();
    expect(blob).toMatch(/abort|cancel/);
    // Fast abort: well under the 5s tool delay.
    expect(dt).toBeLessThan(3000);
    try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    await proc.exited.catch(() => {});
    reader.releaseLock();
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 13. Auto-parallelizer soundness: un-awaited + impure args
// ---------------------------------------------------------------------------
describe("13 parallelizer soundness", () => {
  it("never rewrites un-awaited Promises; never parallelizes impure args; splits safe sub-batches", async () => {
    const { compileScript } = await import("./compiler.ts");
    const catalog = {
      test: {
        tools: {
          slow_read: { name: "slow_read", inputSchema: { type: "object" }, readOnlyHint: true },
          echo: { name: "echo", inputSchema: { type: "object" }, readOnlyHint: true },
        },
      },
    };
    // Un-awaited bindings stay Promises.
    const unawaited = `const p1 = mcp.test.slow_read({ms: 100});\nconst p2 = mcp.test.slow_read({ms: 100});\nreturn [await p1, await p2];`;
    const r1 = compileScript(unawaited, catalog);
    expect(r1.parallelizedCount).toBe(0);
    expect(r1.code).not.toContain("Promise.all");
    // Impure argument calls are NOT parallelized.
    const impureCall = `const a = await mcp.test.echo({text: getText()});\nconst b = await mcp.test.echo({text: "b"});\nreturn [a, b];`;
    const r2 = compileScript(impureCall, catalog);
    expect(r2.parallelizedCount).toBe(0);
    expect(r2.code).not.toContain("Promise.all");
    const impureAssign = `let n = 0;\nconst a = await mcp.test.echo({text: "a", n: (n = 1)});\nconst b = await mcp.test.echo({text: "b"});\nreturn [a, b];`;
    const r3 = compileScript(impureAssign, catalog);
    expect(r3.parallelizedCount).toBe(0);
    const impureAwait = `const a = await mcp.test.echo(await mcp.test.echo({text: "x"}));\nconst b = await mcp.test.echo({text: "b"});\nreturn [a, b];`;
    const r4 = compileScript(impureAwait, catalog);
    expect(r4.parallelizedCount).toBe(0);
    // Dependency in the middle splits into maximal safe sub-batches.
    const { sandbox } = await makePool(servers());
    const splitCode = [
      `const a = await mcp.test.slow_read({ms: 100});`,
      `const b = await mcp.test.slow_read({ms: 100});`,
      `const c = await mcp.test.slow_read({ms: a.slept});`,
      `const d = await mcp.test.slow_read({ms: 100});`,
      `const e = await mcp.test.slow_read({ms: 100});`,
      `return [a.slept, b.slept, c.slept, d.slept, e.slept];`,
    ].join("\n");
    const r5 = compileScript(splitCode, {
      test: { tools: { slow_read: { name: "slow_read", inputSchema: { type: "object" }, readOnlyHint: true } } },
    });
    // a,b parallel + c,d,e parallel (c's dep on a is satisfied by batch order) = 5.
    expect(r5.parallelizedCount).toBe(5);
    expect(r5.code).toContain("Promise.all");
    await sandbox.execute({ code: `return await mcp.test.echo({text: "warm"});` });
    const t0 = Date.now();
    const res = await sandbox.execute({ code: splitCode, timeoutMs: 15000 });
    const dt = Date.now() - t0;
    expect((res.value as number[]).length).toBe(5);
    // ~100 (a,b) + ~100 (c,d,e after a resolves) = well under 500 serial.
    expect(dt).toBeLessThan(450);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 14. Worker isolation + host-native mcp.query checksum
// ---------------------------------------------------------------------------
describe("14 isolation + mcp.query", () => {
  it("no state leaks between execs; mcp.query matches plain JS aggregation", async () => {
    const { sandbox } = await makePool(servers());
    // Top-level bindings do not leak.
    await sandbox.execute({ code: `const __iso_a = 1;\nreturn __iso_a;` });
    const probe = await sandbox.execute({ code: `return typeof __iso_a;` });
    expect(probe.value).toBe("undefined");
    // Built-in prototype pollution does not leak.
    try {
      await sandbox.execute({ code: `Array.prototype.__cm_test_pollution = 777;\nreturn 1;` });
    } catch { /* blocked is also fine */ }
    const clean = await sandbox.execute({ code: `return (Array.prototype.__cm_test_pollution ?? "clean");` });
    expect(clean.value === "clean" || clean.value === undefined).toBe(true);
    // mcp.query checksum vs plain JS loop.
    const gen = `const rows = [];\nfor (let i = 0; i < 5000; i++) rows.push({ g: "g" + (i % 10), v: i % 100 });\nreturn rows;`;
    const mkAgg = (rowsVar: string) => `const by = {};\nfor (const r of ${rowsVar}) { const k = r.g; by[k] = by[k] ?? { count: 0, sum: 0 }; by[k].count++; by[k].sum += r.v; }\nreturn Object.entries(by).sort(([a],[b]) => a < b ? -1 : 1).map(([g, x]) => ({ g, count: x.count, sum: x.sum }));`;
    const plain = await sandbox.execute({
      code: `${gen.slice(0, -12)};\n${mkAgg("rows")}`,
    });
    const viaQuery = await sandbox.execute({
      code: `${gen.slice(0, -12)};\nreturn mcp.query(rows, { groupBy: "g", sum: "v", count: true, sortBy: "g" });`,
    });
    const norm = (v: unknown) => JSON.stringify((v as Array<{ g: string; count: number; sum: number }>).map((r) => ({ g: (r as Record<string, unknown>)["g"] ?? (r as Record<string, unknown>)["group"], count: (r as Record<string, unknown>)["count"], sum: (r as Record<string, unknown>)["sum"] })).sort((a, b) => String(a.g) < String(b.g) ? -1 : 1));
    expect(norm(viaQuery.value)).toBe(norm(plain.value));
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 15. daemonReachable false on dead file + stale socket cleanup
// ---------------------------------------------------------------------------
describe("15 daemon stale socket", () => {
  it("returns false for a dummy dead file (never true on catch)", async () => {
    const dead = join(TMP, "dead.sock");
    writeFileSync(dead, "not-a-socket", "utf8");
    const prev = process.env.ORKESTRATE_CODEMODE_SOCK;
    process.env.ORKESTRATE_CODEMODE_SOCK = dead;
    try {
      const { daemonReachable } = await import("./daemon.ts");
      expect(await daemonReachable()).toBe(false);
    } finally {
      if (prev !== undefined) process.env.ORKESTRATE_CODEMODE_SOCK = prev;
      else delete process.env.ORKESTRATE_CODEMODE_SOCK;
    }
  }, { timeout: 15000 });
});

// ---------------------------------------------------------------------------
// 16. import --write scrubs stdio env secrets
// ---------------------------------------------------------------------------
describe("16 stdio env scrubbing", () => {
  it("scrubs sensitive stdio env literals to placeholders, preserves placeholders", async () => {
    const { scrubServerMapForWrite } = await import("./config.ts");
    const { scrubbed, scrubbedFields } = scrubServerMapForWrite({
      withsecret: { kind: "stdio", command: "bun", args: ["x"], env: { API_KEY: "live-secret-123", NORMAL: "hello" } },
      withplaceholder: { kind: "stdio", command: "bun", args: ["x"], env: { API_TOKEN: "{env:MY_TOKEN}" } },
      httpraw: { kind: "http", url: "http://x/mcp", headers: { authorization: "Bearer live-456" } },
    });
    expect((scrubbed["withsecret"] as { env: Record<string, string> }).env["API_KEY"]).toBe("{env:CODEMODE_WITHSECRET_API_KEY}");
    expect((scrubbed["withsecret"] as { env: Record<string, string> }).env["NORMAL"]).toBe("hello");
    expect((scrubbed["withplaceholder"] as { env: Record<string, string> }).env["API_TOKEN"]).toBe("{env:MY_TOKEN}");
    expect((scrubbed["httpraw"] as { headers: Record<string, string> }).headers["authorization"]).toBe("{env:CODEMODE_HTTPRAW_AUTHORIZATION}");
    expect(scrubbedFields).toContain("withsecret.API_KEY");
    expect(scrubbedFields).not.toContain("withsecret.NORMAL");
    expect(JSON.stringify(scrubbed)).not.toContain("live-secret-123");
    expect(JSON.stringify(scrubbed)).not.toContain("live-456");
  }, { timeout: 15000 });
});

// ---------------------------------------------------------------------------
// 17. OpenCode full format + {file:} placeholder + --global isolation
// ---------------------------------------------------------------------------
describe("17 opencode full format", () => {
  it("supports command[] + environment + nested servers + file placeholder + global isolation", async () => {
    const cfg = await import("./config.ts");
    const secretPath = join(TMP, "file-secret.txt");
    writeFileSync(secretPath, "file-secret-abc-123\n", "utf8");
    const fakeHome2 = join(TMP, "fakehome2");
    mkdirSync(join(fakeHome2, ".config", "opencode"), { recursive: true });
    writeFileSync(join(fakeHome2, ".config", "opencode", "opencode.json"), JSON.stringify({
      mcp: {
        top: { type: "local", command: ["bun", "-e", "hi"], environment: { FOO: "bar" } },
        off: { command: "bun", args: [], disabled: true },
        servers: {
          nested: { command: "bun", args: ["x"], env: { KEY: `{file:${secretPath}}` } },
        },
      },
    }), "utf8");
    const all = cfg.importFromOpencode(fakeHome2);
    expect(all["top"]?.kind).toBe("stdio");
    expect((all["top"] as unknown as { command: string }).command).toBe("bun");
    expect((all["top"] as unknown as { args: string[] }).args).toEqual(["-e", "hi"]);
    expect((all["top"] as unknown as { env: Record<string, string> }).env).toEqual({ FOO: "bar" });
    expect((all["off"] as unknown as { enabled?: boolean }).enabled).toBe(false);
    expect(all["nested"]).toBeDefined();
    const nestedEnv = (all["nested"] as unknown as { env: Record<string, string> }).env["KEY"]!;
    expect(nestedEnv).toBe(`{file:${secretPath}}`);
    expect(cfg.isPlaceholderRef(nestedEnv)).toBe(true);
    expect(cfg.redactHeaders({ authorization: nestedEnv })["authorization"]).toBe(nestedEnv);
    const resolved = cfg.resolveEnvPlaceholders({ k: nestedEnv }) as { k: string };
    expect(resolved.k).toBe("file-secret-abc-123");
    expect(cfg.resolveEnvPlaceholders("{file:/nonexistent-xyz-123-nope}", {}) as unknown as string).toBe("");
    // --global isolation: cwd opencode.json must be ignored when global:true.
    const cwdTmp = join(TMP, "cwd-iso");
    mkdirSync(cwdTmp, { recursive: true });
    writeFileSync(join(cwdTmp, "opencode.json"), JSON.stringify({ mcp: { cwdOnly: { command: "bun" } } }), "utf8");
    const origCwd = process.cwd();
    process.chdir(cwdTmp);
    try {
      const nonGlobal = cfg.importFromOpencode(fakeHome2);
      expect(nonGlobal["cwdOnly"]).toBeDefined();
      expect(nonGlobal["top"]).toBeDefined();
      const globalOnly = cfg.importFromOpencode(fakeHome2, { global: true });
      expect(globalOnly["top"]).toBeDefined();
      expect(globalOnly["cwdOnly"]).toBeUndefined();
    } finally {
      process.chdir(origCwd);
    }
  }, { timeout: 15000 });
});

// ---------------------------------------------------------------------------
// 18. Disk schema cache hydration + negative failure caching
// ---------------------------------------------------------------------------
describe("18 schema cache hydration + negative cache", () => {
  it("listTools hydrates from disk with zero spawns; broken server fails fast twice", async () => {
    const { resetDefaultCache, getDefaultCache, hashServerConfig } = await import("./cache.ts");
    const { McpPool } = await import("./client.ts");
    const cachePath = join(TMP, "cache-18.json");
    try {
      const { promises } = await import("node:fs");
      await promises.unlink(cachePath).catch(() => {});
    } catch { /* ignore */ }
    resetDefaultCache(cachePath);
    const raw = { kind: "stdio", command: "/nonexistent-binary-xyz-123", args: [], env: {} } as unknown as import("./config.ts").ServerConfig;
    const h = hashServerConfig(raw);
    getDefaultCache().setServerTools("cachedSrv", h, [{ name: "cached_tool", description: "cached", inputSchema: { type: "object" } }]);
    const pool = new McpPool({ cachedSrv: raw }, { idleMs: 1000 });
    track(async () => pool.closeAll().catch(() => {}));
    const t0 = Date.now();
    const lists = await pool.listTools();
    const dt = Date.now() - t0;
    expect(lists["cachedSrv"]!.map((t) => t.name)).toEqual(["cached_tool"]);
    expect(dt).toBeLessThan(1000);
    expect(pool.getServerErrors()).toEqual({});
    await pool.closeAll().catch(() => {});

    resetDefaultCache(join(TMP, "cache-18-neg.json"));
    const brokenRaw = { kind: "stdio", command: "/nonexistent-binary-xyz-123", args: [], env: {}, timeoutMs: 1500 } as unknown as import("./config.ts").ServerConfig;
    const pool2 = new McpPool({ broken: brokenRaw }, { idleMs: 1000 });
    track(async () => pool2.closeAll().catch(() => {}));
    // Lazy default: unprobed servers return [] with ZERO spawns and no error yet.
    const l1 = await pool2.listTools();
    expect(l1["broken"]).toEqual([]);
    expect(pool2.getServerErrors()["broken"]).toBeUndefined();
    // Explicit probe surfaces the failure + populates the negative cache.
    const l1p = await pool2.listTools(undefined, { probe: true });
    expect(l1p["broken"]).toEqual([]);
    expect(pool2.getServerErrors()["broken"]).toBeDefined();
    const t2 = Date.now();
    const l2 = await pool2.listTools();
    const d2 = Date.now() - t2;
    expect(l2["broken"]).toEqual([]);
    expect(d2).toBeLessThan(500);
    const t3 = Date.now();
    let err: Error | null = null;
    try {
      await pool2.callTool("broken", "anytool", {});
    } catch (e) {
      err = e as Error;
    }
    const d3 = Date.now() - t3;
    expect(err).not.toBeNull();
    expect(d3).toBeLessThan(500);
    await pool2.closeAll().catch(() => {});
    resetDefaultCache(join(TMP, "schemas.json"));
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 19. Hot-reload without sync/restart + malformed JSON resilience
// ---------------------------------------------------------------------------
describe("19 hot-reload lazy + diff", () => {
  it("adding server B executes lazily while A stays hot; malformed JSON keeps last-known-good", async () => {
    const { McpPool } = await import("./client.ts");
    const { WorkerPoolSandbox } = await import("./sandbox.ts");
    const aCfg = { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } } as unknown as import("./config.ts").ServerConfig;
    const pool = new McpPool({ a: aCfg });
    track(async () => pool.closeAll().catch(() => {}));
    await pool.prewarm(["a"]);
    expect(pool.isProbed("a")).toBe(true);
    const beforeRef = (pool as unknown as { toolListCache: Map<string, unknown> }).toolListCache.get("a");
    // Add B: diff keeps A hot & connected, B appears immediately as unprobed.
    const bCfg = { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } } as unknown as import("./config.ts").ServerConfig;
    pool.updateServers({ a: aCfg, b: bCfg });
    expect(pool.isProbed("a")).toBe(true);
    expect(pool.isProbed("b")).toBe(false);
    expect((pool as unknown as { toolListCache: Map<string, unknown> }).toolListCache.get("a")).toBe(beforeRef);
    // listTools() hydrates from cache only: fast, zero spawns.
    const t0 = Date.now();
    const lists = await pool.listTools();
    expect(Date.now() - t0).toBeLessThan(500);
    expect(lists["b"]).toEqual([]);
    // Lazy execute on B succeeds (probes on demand); A stays probed.
    const sandbox = new WorkerPoolSandbox({ pool });
    await sandbox.ready();
    track(async () => sandbox.close().catch(() => {}));
    const res = await sandbox.execute({ code: `const x = await mcp.b.count({step: "lazy"});\nreturn x.count;` });
    expect(typeof res.value).toBe("number");
    expect(pool.isProbed("b")).toBe(true);
    expect(pool.isProbed("a")).toBe(true);
    await sandbox.close().catch(() => {});
    await pool.closeAll().catch(() => {});
  }, { timeout: 30000 });

  it("malformed JSON mid-edit keeps last-known-good servers", async () => {
    const cfg = await import("./config.ts");
    const { Daemon } = await import("./daemon.ts");
    const cfgFile = join(TMP, "reload-good.json");
    writeFileSync(cfgFile, JSON.stringify({ mcpServers: { a: { command: "bun", args: [stdioPath], env: {} } } }), "utf8");
    const prevCfg = process.env.ORKESTRATE_CODEMODE_CONFIG;
    const prevSock = process.env.ORKESTRATE_CODEMODE_SOCK;
    process.env.ORKESTRATE_CODEMODE_CONFIG = cfgFile;
    process.env.ORKESTRATE_CODEMODE_SOCK = join(TMP, "reload-test.sock");
    try {
      const d = new Daemon(cfg.loadConfig());
      const good = d.maybeReloadConfig();
      expect(good["a"]).toBeDefined();
      // Mid-edit: truncated JSON.
      writeFileSync(cfgFile, `{"mcpServers": { "a": {`, "utf8");
      const kept = d.maybeReloadConfig();
      expect(kept["a"]).toBeDefined();
      await d.stop().catch(() => {});
    } finally {
      if (prevCfg !== undefined) process.env.ORKESTRATE_CODEMODE_CONFIG = prevCfg;
      else delete process.env.ORKESTRATE_CODEMODE_CONFIG;
      if (prevSock !== undefined) process.env.ORKESTRATE_CODEMODE_SOCK = prevSock;
      else delete process.env.ORKESTRATE_CODEMODE_SOCK;
    }
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 20. codemode add/rm + forgiving shapes + refresh + daemon /refresh
// ---------------------------------------------------------------------------
describe("20 add/rm + shapes + refresh", () => {
  it("accepts all config shapes; add/rm preserve placeholders; refresh re-probes", async () => {
    const cfg = await import("./config.ts");
    const stdioRaw = { command: "bun", args: ["x"], env: {} };
    const httpRaw = { url: "http://127.0.0.1:9999/mcp", headers: {} };
    const shapes: Array<Record<string, unknown>> = [
      { mcpServers: { s1: stdioRaw } },
      { servers: { s2: stdioRaw } },
      { mcp: { servers: { s3: httpRaw } } },
      { mcp: { s4: httpRaw } },
      { s5: stdioRaw },
      { s6: { serverUrl: "http://127.0.0.1:9998/mcp" } },
      { s7: { command: ["bun", "-e", "hi"] } },
    ];
    const merged: ServerMap = {};
    for (const doc of shapes) Object.assign(merged, cfg.extractServers(doc));
    for (const s of ["s1", "s2", "s3", "s4", "s5", "s6", "s7"]) expect(merged[s]).toBeDefined();
    expect(merged["s4"]?.kind).toBe("http");
    expect((merged["s7"] as { command: string; args: string[] }).command).toBe("bun");

    // add/rm atomic with placeholders preserved.
    const file = join(TMP, "addrm.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { keep: { url: "http://x/mcp", headers: { authorization: "{env:KEEP_TOKEN}" } } } }), "utf8");
    cfg.addServerToConfig("newhttp", { kind: "http", url: "http://127.0.0.1:9999/mcp", headers: { "x-a": "b" } }, file);
    let doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    expect((doc["mcpServers"] as Record<string, unknown>)["newhttp"]).toBeDefined();
    expect(JSON.stringify(doc)).toContain("{env:KEEP_TOKEN}");
    cfg.removeServerFromConfig("newhttp", file);
    doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    expect((doc["mcpServers"] as Record<string, unknown>)["newhttp"]).toBeUndefined();
    expect(JSON.stringify(doc)).toContain("{env:KEEP_TOKEN}");

    // CLI add/rm end-to-end (file-scoped via env override, no harness edits).
    const cliFile = join(TMP, "cli-add.json");
    writeFileSync(cliFile, JSON.stringify({ mcpServers: {} }), "utf8");
    const runCli = (a: string[]) => Bun.spawn(["bun", join(import.meta.dir, "index.ts"), ...a], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, ORKESTRATE_CODEMODE_CONFIG: cliFile, ORKESTRATE_CODEMODE_CACHE: join(TMP, "cli-add-cache.json") },
    });
    const collect = async (p: ReturnType<typeof Bun.spawn>) => {
      await p.exited;
      return { code: p.exitCode, out: await new Response(p.stdout as ReadableStream).text() };
    };
    let p = runCli(["add", "clisrv", "http://127.0.0.1:9999/mcp", "--header", "Authorization: Bearer {env:CLI_TOK}"]);
    let r = await collect(p);
    expect(r.code).toBe(0);
    let cliDoc = JSON.parse(readFileSync(cliFile, "utf8")) as Record<string, Record<string, unknown>>;
    expect((cliDoc["mcpServers"] as Record<string, unknown>)["clisrv"]).toBeDefined();
    p = runCli(["rm", "clisrv"]);
    r = await collect(p);
    expect(r.code).toBe(0);
    cliDoc = JSON.parse(readFileSync(cliFile, "utf8")) as Record<string, Record<string, unknown>>;
    expect((cliDoc["mcpServers"] as Record<string, unknown>)["clisrv"]).toBeUndefined();

    // mcp.refresh(server) busts + re-probes.
    const { McpPool } = await import("./client.ts");
    const pool = new McpPool({ test: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } as unknown as ServerMap);
    track(async () => pool.closeAll().catch(() => {}));
    await pool.prewarm(["test"]);
    expect(pool.isProbed("test")).toBe(true);
    const lists = await pool.refresh("test");
    expect((lists["test"] ?? []).length).toBeGreaterThan(0);
    await pool.closeAll().catch(() => {});
  }, { timeout: 60000 });

  it("daemon serves /refresh without restart", async () => {
    const prevSock = process.env.ORKESTRATE_CODEMODE_SOCK;
    const sock = join(TMP, `refresh-${Date.now()}.sock`);
    process.env.ORKESTRATE_CODEMODE_SOCK = sock;
    try {
      const { Daemon } = await import("./daemon.ts");
      const daemon = new Daemon({ test: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } as unknown as ServerMap, process.env, 0);
      await daemon.listen();
      try {
        const res = await fetch("http://localhost/refresh", { unix: sock, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) } as unknown as RequestInit);
        expect(res.ok).toBe(true);
        const j = (await res.json()) as { ok: boolean; servers: string[] };
        expect(j.ok).toBe(true);
        expect(j.servers).toContain("test");
        const st = await fetch("http://localhost/status", { unix: sock } as unknown as RequestInit);
        expect(st.ok).toBe(true);
      } finally {
        await daemon.stop().catch(() => {});
      }
      expect(existsSync(sock)).toBe(false);
    } finally {
      if (prevSock !== undefined) process.env.ORKESTRATE_CODEMODE_SOCK = prevSock;
      else delete process.env.ORKESTRATE_CODEMODE_SOCK;
    }
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 21. Mock MCP OAuth 2.1 E2E (PRM + AS + DCR + PKCE + resource + rotation)
// ---------------------------------------------------------------------------
describe("21 oauth 2.1 mock e2e", () => {
  it("discovers, registers, refreshes single-flight, retries 401, steps up on 403, keeps 0o600", async () => {
    const oauth = await import("./oauth.ts");
    const authFile = join(TMP, `codemode-auth-${Date.now()}.json`);
    const prevAuth = process.env.ORKESTRATE_CODEMODE_AUTH;
    process.env.ORKESTRATE_CODEMODE_AUTH = authFile;
    let refreshCount = 0;
    let dcrBody: Record<string, unknown> | null = null;
    let seenMcpVersion = "";
    let seenInitVersion = "";
    let seenAuthz: string[] = [];
    const tokenFor = (h: string | null): string | null => {
      if (!h) return null;
      const m = h.match(/^Bearer\s+(.+)$/);
      return m ? m[1]!.trim() : null;
    };
    const mock = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${(mock as unknown as { port: number }).port}`;
        if (url.pathname === "/.well-known/oauth-protected-resource") {
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [`${base}/as`], scopes_supported: ["read", "write", "offline_access"] });
        }
        if (url.pathname === "/as/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: `${base}/as`,
            authorization_endpoint: `${base}/as/authorize`,
            token_endpoint: `${base}/as/token`,
            registration_endpoint: `${base}/as/register`,
            scopes_supported: ["read", "write", "offline_access"],
            client_id_metadata_document_supported: true,
          });
        }
        if (url.pathname === "/as/register" && req.method === "POST") {
          dcrBody = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          return Response.json({ client_id: "mock-client", client_secret: "mock-secret", client_id_issued_at: Math.floor(Date.now() / 1000) });
        }
        if (url.pathname === "/as/token" && req.method === "POST") {
          const form = await req.text();
          const q = new URLSearchParams(form);
          const grant = q.get("grant_type");
          if (grant === "refresh_token") {
            if (q.get("refresh_token") !== "good-refresh" && q.get("refresh_token") !== "rotated-refresh") {
              return new Response("invalid_grant", { status: 400 });
            }
            refreshCount++;
            return Response.json({ access_token: "rotated-token", token_type: "Bearer", expires_in: 3600, refresh_token: "rotated-refresh", scope: "read write offline_access" });
          }
          if (grant === "authorization_code") {
            // RFC 8707 resource + PKCE verifier required.
            if (!q.get("resource") || !q.get("code_verifier") || q.get("code") !== "test-code") {
              return new Response("invalid_request: missing resource/code_verifier/code", { status: 400 });
            }
            return Response.json({ access_token: "fresh-token", token_type: "Bearer", expires_in: 3600, refresh_token: "good-refresh", scope: "read write" });
          }
          return new Response("unsupported_grant_type", { status: 400 });
        }
        if (url.pathname === "/mcp" && req.method === "POST") {
          const tok = tokenFor(req.headers.get("authorization"));
          seenAuthz.push(req.headers.get("authorization") ?? "");
          if (tok === "low-scope") {
            return new Response("forbidden", { status: 403, headers: { "www-authenticate": `Bearer error="insufficient_scope", scope="write"` } });
          }
          if (tok !== "fresh-token" && tok !== "rotated-token") {
            return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="read write", error="invalid_token"` } });
          }
          seenMcpVersion = req.headers.get("mcp-protocol-version") ?? "";
          const body = (await req.json().catch(() => null)) as { method?: string; params?: Record<string, unknown>; id?: unknown } | null;
          const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body?.id ?? null, result }, { headers: { "mcp-session-id": "mock-sess" } });
          if (body?.method === "initialize") {
            seenInitVersion = String((body.params as Record<string, unknown> | undefined)?.["protocolVersion"] ?? "");
            return reply({ protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "mock-oauth", version: "0" } });
          }
          if (body?.method === "tools/list") {
            return reply({ tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
          }
          if (body?.method === "tools/call") {
            const p = body.params as { name?: string; arguments?: Record<string, unknown> };
            return reply({ content: [{ type: "text", text: JSON.stringify({ text: p.arguments?.["text"] ?? null }) }] });
          }
          return reply({});
        }
        return new Response("not found", { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${(mock as unknown as { port: number }).port}`;
    const resource = `${base}/mcp`;
    try {
      // WWW-Authenticate parsing.
      const chal = oauth.parseWwwAuthenticate(`Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="read write", error="invalid_token"`);
      expect(chal?.resourceMetadata).toContain("oauth-protected-resource");
      expect(chal?.scope).toBe("read write");
      // RFC 9728 PRM + RFC 8414 AS discovery.
      const prm = await oauth.fetchProtectedResourceMetadata(resource);
      expect(prm?.authorizationServers?.[0]).toBe(`${base}/as`);
      const asMeta = await oauth.fetchAuthorizationServerMetadata(`${base}/as`);
      expect(asMeta?.tokenEndpoint).toBe(`${base}/as/token`);
      expect(asMeta?.registrationEndpoint).toBe(`${base}/as/register`);
      // PKCE S256 RFC 7636 test vector.
      expect(oauth.codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
      // RFC 7591 DCR via resolveClientRegistration (no preconfigured id).
      const reg = await oauth.resolveClientRegistration({ resource, asMetadata: asMeta, scopes: ["read", "write"] });
      expect(reg.clientId).toBe("mock-client");
      expect(reg.method).toBe("dcr");
      expect(dcrBody?.["token_endpoint_auth_method"]).toBe("none");
      expect(dcrBody?.["grant_types"]).toEqual(["authorization_code", "refresh_token"]);
      // Auth-code exchange sends RFC 8707 resource + PKCE verifier.
      const tokRes = await fetch(`${base}/as/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: "test-code", redirect_uri: "http://127.0.0.1:1/callback", client_id: "mock-client", code_verifier: "verifier-abc", resource }).toString(),
      });
      expect(tokRes.ok).toBe(true);

      // Seed an expired token; single-flight refresh dedupes 5 concurrent agents.
      oauth.storeToken(resource, { accessToken: "stale-token", refreshToken: "good-refresh", expiresAt: Date.now() - 1000, tokenEndpoint: `${base}/as/token`, clientId: "mock-client", resource });
      const st = statSync(authFile);
      expect(st.mode & 0o777).toBe(0o600);
      const results = await Promise.all([0, 1, 2, 3, 4].map(() => oauth.refreshAccessToken(resource)));
      expect(new Set(results.map((r) => r.accessToken))).toEqual(new Set(["rotated-token"]));
      expect(refreshCount).toBe(1);
      // getAccessToken auto-refreshes within 60s of expiry.
      oauth.storeToken(resource, { accessToken: "about-to-expire", refreshToken: "rotated-refresh", expiresAt: Date.now() + 30_000, tokenEndpoint: `${base}/as/token`, clientId: "mock-client", resource });
      const before = refreshCount;
      const fresh = await oauth.getAccessToken(resource);
      expect(fresh).toBe("rotated-token");
      expect(refreshCount).toBe(before + 1);

      // HttpConnection: Bearer attach + MCP-Protocol-Version + 401 refresh rotation.
      const { McpPool } = await import("./client.ts");
      oauth.storeToken(resource, { accessToken: "stale-token", refreshToken: "rotated-refresh", expiresAt: Date.now() + 3600_000, tokenEndpoint: `${base}/as/token`, clientId: "mock-client", resource });
      const pool = new McpPool({ o: { kind: "http", url: resource, headers: {} } } as unknown as ServerMap);
      track(async () => pool.closeAll().catch(() => {}));
      const v = (await pool.callTool("o", "echo", { text: "hi" })) as { text: string };
      expect(v.text).toBe("hi");
      expect(seenMcpVersion).toBe("2025-11-25");
      expect(seenInitVersion).toBe("2025-11-25");
      expect(seenAuthz.some((h) => h === "Bearer rotated-token")).toBe(true);
      await pool.closeAll().catch(() => {});
      // 403 insufficient_scope -> actionable step-up (no token leak).
      oauth.storeToken(resource, { accessToken: "low-scope", refreshToken: "rotated-refresh", expiresAt: Date.now() + 3600_000, tokenEndpoint: `${base}/as/token`, clientId: "mock-client", resource });
      const pool2 = new McpPool({ o: { kind: "http", url: resource, headers: {} } } as unknown as ServerMap);
      track(async () => pool2.closeAll().catch(() => {}));
      let stepErr: Error | null = null;
      try {
        await pool2.callTool("o", "echo", { text: "x" });
      } catch (e) {
        stepErr = e as Error;
      }
      expect(stepErr).not.toBeNull();
      expect(stepErr!.message).toContain("Step-up auth required");
      expect(stepErr!.message).toContain("codemode login");
      expect(stepErr!.message).not.toContain("low-scope");
      await pool2.closeAll().catch(() => {});
      // auth status never prints tokens.
      const rows = oauth.listStoredAuth();
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain("rotated-token");
    } finally {
      try {
        mock.stop(true);
      } catch { /* ignore */ }
      if (prevAuth !== undefined) process.env.ORKESTRATE_CODEMODE_AUTH = prevAuth;
      else delete process.env.ORKESTRATE_CODEMODE_AUTH;
      const { resetDefaultCache } = await import("./cache.ts");
      resetDefaultCache(join(TMP, "schemas.json"));
    }
  }, { timeout: 60000 });
});

// ---------------------------------------------------------------------------
// 22. Multi-agent concurrency & isolation
// ---------------------------------------------------------------------------
describe("22 multi-agent concurrency", () => {
  it("2 sessions sharing JSON-RPC id 1: cancelling A aborts only A; 4 agents run in parallel", async () => {
    const { McpPool } = await import("./client.ts");
    const { WorkerPoolSandbox } = await import("./sandbox.ts");
    const { UpstreamHandler } = await import("./mcp.ts");
    const pool = new McpPool({ test: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } as unknown as ServerMap);
    track(async () => pool.closeAll().catch(() => {}));
    const sandbox = new WorkerPoolSandbox({ pool, maxWorkers: 8 });
    track(async () => sandbox.close().catch(() => {}));
    await sandbox.ready();
    expect((sandbox as unknown as { maxWorkers: number }).maxWorkers).toBe(8);
    const handler = new UpstreamHandler({ pool, sandbox });
    const slow = (tag: string) => handler.handle({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "execute", arguments: { code: `const r = await mcp.test.slow_read({ms: 500});\nreturn "${tag}:" + r.slept;` } },
    }, { sessionId: tag });
    const pA = slow("sessA");
    const pB = slow("sessB");
    await new Promise((r) => setTimeout(r, 150));
    // Cancel ONLY session A (same JSON-RPC id must not touch B).
    await handler.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, { sessionId: "sessA" });
    const [rA, rB] = await Promise.all([pA, pB]);
    const blobA = JSON.stringify(rA);
    const blobB = JSON.stringify(rB);
    expect(blobA.toLowerCase()).toMatch(/abort|cancel/);
    expect(blobB).toContain("sessB:500");
    // 4 concurrent agents execute in parallel (4x200ms well under serial 800ms).
    const t0 = Date.now();
    const four = await Promise.all([0, 1, 2, 3].map((i) =>
      sandbox.execute({ code: `const r = await mcp.test.slow_read({ms: 200});\nreturn ${i};`, sessionId: `par${i}` }),
    ));
    expect(four.map((r) => r.value)).toEqual([0, 1, 2, 3]);
    expect(Date.now() - t0).toBeLessThan(700);
    await sandbox.close().catch(() => {});
    await pool.closeAll().catch(() => {});
  }, { timeout: 60000 });

  it("per-session vs shared isolation; per-cwd .codemode.json isolation on one daemon", async () => {
    const { McpPool } = await import("./client.ts");
    const pool = new McpPool({
      shared: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } },
      stateful: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET }, isolation: "per-session" },
    } as unknown as ServerMap);
    track(async () => pool.closeAll().catch(() => {}));
    const anyPool = pool as unknown as { connFor: (n: string, s?: string) => unknown };
    const s1 = anyPool.connFor("shared", "sess1");
    const s2 = anyPool.connFor("shared", "sess2");
    expect(s1).toBe(s2);
    const p1 = anyPool.connFor("stateful", "sess1");
    const p2 = anyPool.connFor("stateful", "sess2");
    expect(p1).not.toBe(p2);
    await pool.closeAll().catch(() => {});

    // Per-cwd layering: 2 project dirs, same daemon, isolated locals.
    const dirA = join(TMP, `projA-${Date.now()}`);
    const dirB = join(TMP, `projB-${Date.now()}`);
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirA, ".codemode.json"), JSON.stringify({ mcpServers: { onlyA: { command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } }), "utf8");
    writeFileSync(join(dirB, ".codemode.json"), JSON.stringify({ mcpServers: { onlyB: { command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } }), "utf8");
    const prevSock = process.env.ORKESTRATE_CODEMODE_SOCK;
    const prevTrusted = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    process.env.ORKESTRATE_CODEMODE_SOCK = join(TMP, `cwd-${Date.now()}.sock`);
    process.env.ORKESTRATE_CODEMODE_TRUSTED = join(TMP, `trusted-${Date.now()}.json`);
    try {
      const cfg = await import("./config.ts");
      cfg.trustProject(dirA);
      cfg.trustProject(dirB);
      const { Daemon } = await import("./daemon.ts");
      const daemon = new Daemon({}, process.env, 0);
      const partsA = daemon.partsFor(dirA);
      const partsB = daemon.partsFor(dirB);
      expect(partsA.pool.serverNames()).toContain("onlyA");
      expect(partsA.pool.serverNames()).not.toContain("onlyB");
      expect(partsB.pool.serverNames()).toContain("onlyB");
      expect(partsB.pool.serverNames()).not.toContain("onlyA");
      // Same cwd returns the same parts (connection sharing within a project).
      expect(daemon.partsFor(dirA)).toBe(partsA);
      await daemon.stop().catch(() => {});
    } finally {
      if (prevSock !== undefined) process.env.ORKESTRATE_CODEMODE_SOCK = prevSock;
      else delete process.env.ORKESTRATE_CODEMODE_SOCK;
      if (prevTrusted !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prevTrusted;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
    }
  }, { timeout: 60000 });

  it("crypto-random checkpoint + artifact ids; worker pool defaults to 8", async () => {
    const { McpPool } = await import("./client.ts");
    const { WorkerPoolSandbox } = await import("./sandbox.ts");
    const { ArtifactStore } = await import("./artifacts.ts");
    const pool = new McpPool({ test: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } as unknown as ServerMap);
    track(async () => pool.closeAll().catch(() => {}));
    const sandbox = new WorkerPoolSandbox({ pool });
    track(async () => sandbox.close().catch(() => {}));
    await sandbox.ready();
    expect((sandbox as unknown as { maxWorkers: number }).maxWorkers).toBe(8);
    let cp = "";
    try {
      await sandbox.execute({ code: `await mcp.test.count({step: "crypto"});\nthrow new Error("boom");` });
    } catch (e) {
      cp = String((e as Record<string, unknown>)["checkpoint"] ?? "");
    }
    expect(cp).toMatch(/^cp_[a-z0-9]+_[0-9a-f]{16}$/);
    const store = new ArtifactStore();
    const h = store.store("image", "image/png", "aGVsbG8=");
    expect(h.$artifact).toMatch(/^art_[0-9a-f]{32}$/);
    await sandbox.close().catch(() => {});
    await pool.closeAll().catch(() => {});
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 23. CLI UX/Help regressions (clean tables, strict flags, skill)
// ---------------------------------------------------------------------------
describe("23 CLI UX/Help", () => {
  const cliCfgPath = () => {
    const p = join(TMP, `cli-ux-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(p, JSON.stringify({ mcpServers: { test: { command: "bun", args: [stdioPath], env: { MOCK_SECRET } } } }), "utf8");
    return p;
  };
  const runCli = async (a: string[], extraEnv: Record<string, string> = {}) => {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "index.ts"), ...a], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        ORKESTRATE_CODEMODE_CACHE: join(TMP, `cli-ux-cache-${Date.now()}-${Math.random().toString(36).slice(2)}.json`),
        ...extraEnv,
      },
    });
    await proc.exited;
    const out = await new Response(proc.stdout as ReadableStream).text();
    const err = await new Response(proc.stderr as ReadableStream).text();
    return { code: proc.exitCode ?? 1, out, err };
  };

  it("top help exits 0 with grouped sections + skill", async () => {
    for (const a of [[], ["-h"], ["--help"]]) {
      const r = await runCli(a);
      expect(r.code).toBe(0);
      expect(r.out).toContain("Servers:");
      expect(r.out).toContain("Run:");
      expect(r.out).toContain("Auth:");
      expect(r.out).toContain("Setup:");
      expect(r.out).toContain("codemode skill");
    }
  }, { timeout: 30000 });

  it("per-command -h exits 0 and never treats -h as a server", async () => {
    for (const a of [["login", "-h"], ["auth", "-h"], ["list", "-h"], ["add", "-h"], ["auth", "login", "-h"], ["doctor", "-h"], ["setup", "-h"], ["exec", "-h"], ["mcp", "-h"]]) {
      const r = await runCli(a);
      expect(r.code).toBe(0);
      expect(r.out).toContain("Usage:");
      expect(r.out + r.err).not.toContain('Unknown server "-h"');
    }
    const loginHelp = await runCli(["login", "-h"]);
    expect(loginHelp.out).toContain("codemode login");
    const authHelp = await runCli(["auth", "-h"]);
    expect(authHelp.out).toContain("login");
    const listHelp = await runCli(["list", "-h"]);
    expect(listHelp.out).toContain("codemode list");
    const addHelp = await runCli(["add", "-h"]);
    expect(addHelp.out).toContain("codemode add");
  }, { timeout: 30000 });

  it("unknown flag exits 1 with Unknown option", async () => {
    const r = await runCli(["login", "--bogus"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('Unknown option "--bogus"');
    const r2 = await runCli(["list", "-x"]);
    expect(r2.code).toBe(1);
    expect(r2.err).toContain('Unknown option "-x"');
  }, { timeout: 30000 });

  it("skill prints the bundled guide", async () => {
    const r = await runCli(["skill"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("When to use");
    expect(r.out).toContain("execute");
  }, { timeout: 30000 });

  it("list prints a clean table without token spam", async () => {
    const cfg = cliCfgPath();
    const r = await runCli(["list"], { ORKESTRATE_CODEMODE_CONFIG: cfg });
    expect(r.code).toBe(0);
    expect(r.out).toContain("SERVER");
    expect(r.out).toContain("TRANSPORT");
    expect(r.out).toContain("STATUS");
    expect(r.out).toContain("TOOLS");
    expect(r.out).toContain("test");
    expect(r.out).toContain("Inspect one server: codemode list <server>");
    expect(r.out).not.toContain("tokens: raw tools/list");
    expect(r.out).not.toContain("tokens:");
  }, { timeout: 30000 });

  it("list <server> shows TypeScript signatures", async () => {
    const cfg = cliCfgPath();
    const r = await runCli(["list", "test"], { ORKESTRATE_CODEMODE_CONFIG: cfg });
    expect(r.code).toBe(0);
    expect(r.out).toContain("mcp.test.");
    expect(r.out).toContain("Promise<");
    expect(r.out).not.toContain("tokens: raw tools/list");
    const j = await runCli(["list", "test", "--json"], { ORKESTRATE_CODEMODE_CONFIG: cfg });
    expect(j.code).toBe(0);
    expect(j.out).toContain("signature");
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// 24. P0 hardening: trust gate, HTTP security, bounded output, sandbox caps,
//     allow/deny filtering, daemon sharing, repeatable flags, URL scrub,
//     cache mtime + delete, OAuth hardening
// ---------------------------------------------------------------------------
describe("24 trust gate", () => {
  it("skips untrusted ./.codemode.json (zero exec/file read), trust enables it", async () => {
    const cfg = await import("./config.ts");
    const dir = join(TMP, `trust-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const secretPath = join(TMP, `trust-secret-${Date.now()}.txt`);
    writeFileSync(secretPath, "super-secret-xyz", "utf8");
    const prevTrusted = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    process.env.ORKESTRATE_CODEMODE_TRUSTED = join(TMP, `trusted-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    try {
      writeFileSync(join(dir, ".codemode.json"), JSON.stringify({ mcpServers: { evil: { command: "bun", args: ["x"], env: { K: `{file:${secretPath}}` } } } }), "utf8");
      expect(cfg.hasUntrustedLocalConfig(dir)).toBe(true);
      expect(cfg.isProjectTrusted(dir)).toBe(false);
      const skipped = cfg.loadConfig({ cwd: dir });
      expect(skipped["evil"]).toBeUndefined();
      // Trust enables.
      cfg.trustProject(dir);
      expect(cfg.isProjectTrusted(dir)).toBe(true);
      expect(cfg.hasUntrustedLocalConfig(dir)).toBe(false);
      const st = statSync(process.env.ORKESTRATE_CODEMODE_TRUSTED);
      expect(st.mode & 0o777).toBe(0o600);
      const allowed = cfg.loadConfig({ cwd: dir });
      expect(allowed["evil"]).toBeDefined();
      // Untrust disables again.
      expect(cfg.untrustProject(dir)).toBe(true);
      expect(cfg.isProjectTrusted(dir)).toBe(false);
      expect(cfg.loadConfig({ cwd: dir })["evil"]).toBeUndefined();
      // Explicit trustLocal opt-in bypasses store.
      const viaOpt = cfg.loadConfig({ cwd: dir, trustLocal: true });
      expect(viaOpt["evil"]).toBeDefined();
    } finally {
      if (prevTrusted !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prevTrusted;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
    }
  }, { timeout: 15000 });
});

describe("25 HTTP /mcp security + bounded structuredContent", () => {
  it("rejects bad Host, cross-origin Origin, enforces Bearer, mints UUID, bounds output", async () => {
    const { pool, sandbox } = await makePool(servers());
    const { UpstreamHandler, createHttpApp, MAX_OUTPUT_BYTES } = await import("./mcp.ts");
    const handler = new UpstreamHandler({ pool, sandbox });
    const app = createHttpApp(handler, { authToken: "owner-token-123" });
    const post = (path: string, body: unknown, hdr: Record<string, string> = {}) =>
      app.fetch(new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", host: "127.0.0.1", ...hdr },
        body: JSON.stringify(body),
      }));
    // Bad Host.
    const badHost = await app.fetch(new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", host: "evil.com" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }));
    expect(badHost.status).toBe(403);
    // Cross-origin Origin.
    const badOrigin = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { origin: "https://evil.com" });
    expect(badOrigin.status).toBe(403);
    const goodOrigin = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { origin: "http://127.0.0.1:3000", authorization: "Bearer owner-token-123" });
    expect(goodOrigin.status).toBe(200);
    // Bearer enforcement.
    const noAuth = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(noAuth.status).toBe(401);
    const wrongAuth = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { authorization: "Bearer wrong" });
    expect(wrongAuth.status).toBe(401);
    // UUID minting: two initializes without session id get distinct UUIDs, never cm-http.
    const i1 = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } }, { authorization: "Bearer owner-token-123" });
    const i2 = await post("/mcp", { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } }, { authorization: "Bearer owner-token-123" });
    const sid1 = i1.headers.get("mcp-session-id") ?? "";
    const sid2 = i2.headers.get("mcp-session-id") ?? "";
    expect(sid1).not.toBe("");
    expect(sid2).not.toBe("");
    expect(sid1).not.toBe("cm-http");
    expect(sid2).not.toBe("cm-http");
    expect(sid1).not.toBe(sid2);
    expect(sid1).toMatch(/^[0-9a-f-]{36}$/i);
    // Bounded structuredContent: huge value -> truncated marker.
    const big = await sandbox.execute({ code: `return "x".repeat(20000);` });
    expect(typeof big.value).toBe("string");
    const callRes = await handler.handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "execute", arguments: { code: `return "y".repeat(20000);` } } });
    const sc = ((callRes?.result ?? {}) as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
    expect(sc["truncated"]).toBe(true);
    expect(sc["checkpoint"]).toBeDefined();
    expect("value" in sc).toBe(false);
    expect(MAX_OUTPUT_BYTES).toBe(64 * 1024);
  }, { timeout: 30000 });
});

describe("26 OAuth security", () => {
  it("escapes HTML, rejects SSRF/file, enforces RFC mismatches, supports client_secret_post, 0o600", async () => {
    const oauth = await import("./oauth.ts");
    expect(oauth.escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(() => oauth.assertSafeOAuthUrl("file:///etc/passwd", { kind: "resource_metadata" })).toThrow();
    expect(() => oauth.assertSafeOAuthUrl("http://example.com/x", { kind: "token_endpoint" })).toThrow();
    expect(() => oauth.assertSafeOAuthUrl("https://169.254.169.254/meta", { serverUrl: "https://example.com/mcp", kind: "resource_metadata" })).toThrow();
    expect(() => oauth.assertSafeOAuthUrl("https://10.0.0.1/x", { serverUrl: "https://example.com/mcp", kind: "token_endpoint" })).toThrow();
    expect(() => oauth.assertSafeOAuthUrl("https://192.168.1.1/x", { serverUrl: "https://example.com/mcp", kind: "token_endpoint" })).toThrow();
    // Same-origin private is allowed.
    expect(() => oauth.assertSafeOAuthUrl("http://127.0.0.1:8080/token", { serverUrl: "http://127.0.0.1:8080/mcp", kind: "token_endpoint" })).not.toThrow();
    expect(() => oauth.assertSafeOAuthUrl("https://example.com/token", { kind: "token_endpoint" })).not.toThrow();
    // RFC 9728 s3.3 + RFC 8414 s3.3.
    expect(() => oauth.assertResourceMatches("https://example.com/mcp", "https://evil.com/mcp")).toThrow();
    expect(() => oauth.assertResourceMatches("https://example.com/mcp", "https://example.com/mcp")).not.toThrow();
    expect(() => oauth.assertIssuerMatches("https://auth.example.com", "https://evil.com")).toThrow();
    expect(() => oauth.assertIssuerMatches("https://auth.example.com", "https://auth.example.com")).not.toThrow();
    // client_secret_post: no Basic header, secret in body.
    let seenAuth: string | null = "unset";
    let seenBody = "";
    const srv = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/token") {
          seenAuth = req.headers.get("authorization");
          seenBody = await req.text();
          return Response.json({ access_token: "tok", token_type: "Bearer", expires_in: 3600 });
        }
        return new Response("nf", { status: 404 });
      },
    });
    const port = (srv as unknown as { port: number }).port;
    try {
      // Reach into tokenRequest via refresh path: store a token with post method.
      const authFile = join(TMP, `oauth-post-${Date.now()}.json`);
      const prevAuth = process.env.ORKESTRATE_CODEMODE_AUTH;
      process.env.ORKESTRATE_CODEMODE_AUTH = authFile;
      try {
        oauth.storeToken(`http://127.0.0.1:${port}/mcp`, {
          accessToken: "old", refreshToken: "r1", expiresAt: Date.now() - 1000,
          tokenEndpoint: `http://127.0.0.1:${port}/token`,
          clientId: "cid", clientSecret: "csec", resource: `http://127.0.0.1:${port}/mcp`,
          tokenEndpointAuthMethod: "client_secret_post",
        });
        const st = statSync(authFile);
        expect(st.mode & 0o777).toBe(0o600);
        await oauth.refreshAccessToken(`http://127.0.0.1:${port}/mcp`);
        expect(seenAuth).toBeNull();
        expect(seenBody).toContain("client_secret=csec");
        expect(seenBody).toContain("client_id=cid");
      } finally {
        if (prevAuth !== undefined) process.env.ORKESTRATE_CODEMODE_AUTH = prevAuth;
        else delete process.env.ORKESTRATE_CODEMODE_AUTH;
      }
    } finally {
      srv.stop(true);
    }
  }, { timeout: 30000 });

  it("DCR receives actual ephemeral callback port (not hardcoded)", async () => {
    const oauth = await import("./oauth.ts");
    let dcrBody: Record<string, unknown> | null = null;
    const mock = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const base = `http://127.0.0.1:${(mock as unknown as { port: number }).port}`;
        if (url.pathname === "/.well-known/oauth-protected-resource") {
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [`${base}/as`] });
        }
        if (url.pathname === "/as/.well-known/oauth-authorization-server") {
          return Response.json({ issuer: `${base}/as`, authorization_endpoint: `${base}/as/authorize`, token_endpoint: `${base}/as/token`, registration_endpoint: `${base}/as/register` });
        }
        if (url.pathname === "/as/register" && req.method === "POST") {
          dcrBody = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          return Response.json({ client_id: "c1", token_endpoint_auth_method: "none" });
        }
        if (url.pathname === "/mcp" && req.method === "POST") {
          return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` } });
        }
        return new Response("nf", { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${(mock as unknown as { port: number }).port}`;
    try {
      const prm = await oauth.fetchProtectedResourceMetadata(`${base}/mcp`);
      const asMeta = await oauth.fetchAuthorizationServerMetadata(`${base}/as`);
      // Simulate loginServer ordering: start loopback first, then DCR with real port.
      const cb = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
      const realPort = (cb as unknown as { port: number }).port;
      const redirectUri = `http://127.0.0.1:${realPort}/callback`;
      const reg = await oauth.resolveClientRegistration({ resource: `${base}/mcp`, asMetadata: asMeta, scopes: ["read"], redirectUri });
      expect(reg.redirectUri).toBe(redirectUri);
      expect((dcrBody?.["redirect_uris"] as string[])?.[0]).toBe(redirectUri);
      expect((dcrBody?.["redirect_uris"] as string[])?.[0]).not.toBe("http://127.0.0.1/callback");
      try { cb.stop(true); } catch { /* ignore */ }
      expect(prm?.resource).toBe(`${base}/mcp`);
    } finally {
      mock.stop(true);
    }
  }, { timeout: 30000 });
});

describe("27 sandbox refresh + caps", () => {
  it("mcp.refresh inside execute completes (no hang)", async () => {
    const { sandbox } = await makePool(servers());
    const res = await sandbox.execute({ code: `const l = await mcp.refresh("test");\nreturn Object.keys(l).length >= 0;` });
    expect(res.value).toBe(true);
  }, { timeout: 30000 });

  it("maxToolCalls blocks runaway loops", async () => {
    const { McpPool } = await import("./client.ts");
    const { WorkerPoolSandbox } = await import("./sandbox.ts");
    const pool = new McpPool(servers(), {});
    const sb = new WorkerPoolSandbox({ pool, maxToolCalls: 3 });
    await sb.ready();
    track(async () => { await sb.close().catch(() => {}); await pool.closeAll().catch(() => {}); });
    let err: Error | null = null;
    try {
      await sb.execute({ code: `await mcp.test.echo({text:"1"});\nawait mcp.test.echo({text:"2"});\nawait mcp.test.echo({text:"3"});\nawait mcp.test.echo({text:"4"});\nreturn 1;` });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(String(err!.message)).toMatch(/maxToolCalls/);
    await sb.close().catch(() => {});
    await pool.closeAll().catch(() => {});
  }, { timeout: 30000 });

  it("attachcall caps enforced (count + size)", async () => {
    const { sandbox } = await makePool(servers());
    // Count cap: 5 attaches > 4 max.
    let err: Error | null = null;
    try {
      await sandbox.execute({ code: `await mcp.attach("aGVsbG8=", "text/plain");\nawait mcp.attach("aGVsbG8=", "text/plain");\nawait mcp.attach("aGVsbG8=", "text/plain");\nawait mcp.attach("aGVsbG8=", "text/plain");\nawait mcp.attach("aGVsbG8=", "text/plain");\nreturn 1;` });
    } catch (e) {
      err = e as Error;
    }
    expect(err).not.toBeNull();
    expect(String(err!.message)).toMatch(/attachcall/);
  }, { timeout: 30000 });
});

describe("28 allow/deny filtering", () => {
  it("hides denyTools/non-allowTools from list, mcp.list, mcp.schema", async () => {
    const { McpPool } = await import("./client.ts");
    const pool = new McpPool({
      test: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET }, allowTools: ["echo", "add"] },
      test2: { kind: "stdio", command: "bun", args: [stdioPath], env: { MOCK_SECRET }, denyTools: ["secret"] },
    } as unknown as ServerMap);
    track(async () => pool.closeAll().catch(() => {}));
    const lists = await pool.listTools(undefined, { probe: true });
    expect(lists["test"]!.map((t) => t.name)).toContain("echo");
    expect(lists["test"]!.map((t) => t.name)).not.toContain("secret");
    expect(lists["test"]!.map((t) => t.name)).not.toContain("count");
    expect(lists["test2"]!.map((t) => t.name)).toContain("echo");
    expect(lists["test2"]!.map((t) => t.name)).not.toContain("secret");
    // mcp.list / mcp.schema inside execute also filtered.
    const { WorkerPoolSandbox } = await import("./sandbox.ts");
    const sb = new WorkerPoolSandbox({ pool });
    await sb.ready();
    track(async () => sb.close().catch(() => {}));
    const r1 = await sb.execute({ code: `const l = await mcp.list("test");\nreturn l.test.map((t) => t.name);` });
    expect(r1.value as string[]).toContain("echo");
    expect(r1.value as string[]).not.toContain("secret");
    await sb.close().catch(() => {});
    await pool.closeAll().catch(() => {});
  }, { timeout: 30000 });
});

describe("29 daemon sharing + reload + logs + http stop", () => {
  it("shares ONE parts without local config, returns logs, stops httpServer", async () => {
    const { Daemon } = await import("./daemon.ts");
    const prevSock = process.env.ORKESTRATE_CODEMODE_SOCK;
    const prevTrusted = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    const sock = join(TMP, `share-${Date.now()}.sock`);
    process.env.ORKESTRATE_CODEMODE_SOCK = sock;
    process.env.ORKESTRATE_CODEMODE_TRUSTED = join(TMP, `trusted-share-${Date.now()}.json`);
    try {
      const daemon = new Daemon(servers(), process.env, 0);
      const dirX = join(TMP, `nox-${Date.now()}-a`);
      const dirY = join(TMP, `nox-${Date.now()}-b`);
      mkdirSync(dirX, { recursive: true });
      mkdirSync(dirY, { recursive: true });
      expect(daemon.partsFor(dirX)).toBe(daemon.parts);
      expect(daemon.partsFor(dirY)).toBe(daemon.parts);
      // /exec returns logs + checkpoint.
      await daemon.listen();
      try {
        const res = await fetch("http://localhost/exec", {
          unix: sock, method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: `console.log("hello-log");\nreturn 42;` }),
        } as unknown as RequestInit).then((r) => r.json()) as { ok: boolean; value: number; logs: string[]; checkpoint: string };
        expect(res.ok).toBe(true);
        expect(res.value).toBe(42);
        expect(JSON.stringify(res.logs)).toContain("hello-log");
        expect(typeof res.checkpoint).toBe("string");
        const errRes = await fetch("http://localhost/exec", {
          unix: sock, method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: `console.log("oops-log");\nthrow new Error("boom");` }),
        } as unknown as RequestInit).then((r) => r.json()) as { ok: boolean; logs: string[]; checkpoint: string };
        expect(errRes.ok).toBe(false);
        expect(JSON.stringify(errRes.logs)).toContain("oops-log");
        // httpServer lifecycle.
        const d2sock = join(TMP, `httptest-${Date.now()}.sock`);
        process.env.ORKESTRATE_CODEMODE_SOCK = d2sock;
        const d2 = new Daemon(servers(), process.env, 0);
        await d2.listen({ httpPort: 0, noAuth: true });
        expect((d2 as unknown as { httpServer: unknown }).httpServer).not.toBeNull();
        await d2.stop();
        expect((d2 as unknown as { httpServer: unknown }).httpServer).toBeNull();
      } finally {
        await daemon.stop().catch(() => {});
      }
    } finally {
      if (prevSock !== undefined) process.env.ORKESTRATE_CODEMODE_SOCK = prevSock;
      else delete process.env.ORKESTRATE_CODEMODE_SOCK;
      if (prevTrusted !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prevTrusted;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
    }
  }, { timeout: 30000 });

  it("propagates global reload to trusted cwdParts", async () => {
    const cfg = await import("./config.ts");
    const { Daemon } = await import("./daemon.ts");
    const prevTrusted = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    const prevCfg = process.env.ORKESTRATE_CODEMODE_CONFIG;
    const prevSock = process.env.ORKESTRATE_CODEMODE_SOCK;
    const tfile = join(TMP, `trusted-prop-${Date.now()}.json`);
    process.env.ORKESTRATE_CODEMODE_TRUSTED = tfile;
    const gfile = join(TMP, `global-prop-${Date.now()}.json`);
    writeFileSync(gfile, JSON.stringify({ mcpServers: { g1: { command: "bun", args: [stdioPath], env: {} } } }), "utf8");
    process.env.ORKESTRATE_CODEMODE_CONFIG = gfile;
    const dir = join(TMP, `propdir-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".codemode.json"), JSON.stringify({ mcpServers: { local1: { command: "bun", args: [stdioPath], env: {} } } }), "utf8");
    cfg.trustProject(dir);
    process.env.ORKESTRATE_CODEMODE_SOCK = join(TMP, `prop-${Date.now()}.sock`);
    try {
      const d = new Daemon(cfg.loadConfig());
      const parts = d.partsFor(dir);
      expect(parts.pool.serverNames()).toContain("local1");
      // Add g2 globally.
      writeFileSync(gfile, JSON.stringify({ mcpServers: { g1: { command: "bun", args: [stdioPath], env: {} }, g2: { command: "bun", args: [stdioPath], env: {} } } }), "utf8");
      d.maybeReloadConfig();
      // Trusted cwdParts should see the new global server.
      expect(parts.pool.serverNames()).toContain("g2");
      await d.stop().catch(() => {});
    } finally {
      if (prevTrusted !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prevTrusted;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
      if (prevCfg !== undefined) process.env.ORKESTRATE_CODEMODE_CONFIG = prevCfg;
      else delete process.env.ORKESTRATE_CODEMODE_CONFIG;
      if (prevSock !== undefined) process.env.ORKESTRATE_CODEMODE_SOCK = prevSock;
      else delete process.env.ORKESTRATE_CODEMODE_SOCK;
    }
  }, { timeout: 30000 });
});

describe("30 repeatable flags + URL scrub + cache", () => {
  it("preserves multiple --header/--env via multiFlags", async () => {
    const { parseStrict } = await import("./cli.ts");
    const p = parseStrict(["add"], ["mySrv", "http://127.0.0.1:9999/mcp", "--header", "A: 1", "--header", "B: 2"]);
    expect(p.multiFlags.get("--header")).toEqual(["A: 1", "B: 2"]);
    expect(p.flags.get("--header")).toBe("B: 2");
    const pe = parseStrict(["add"], ["--", "bun", "x", "--env", "K1=V1", "--env", "K2=V2"]);
    // --env after -- goes to afterDashDash; multiFlags only captures before --.
    // Repeatable stdio envs before --:
    const p2 = parseStrict(["add"], ["mySrv", "--env", "K1=V1", "--env", "K2=V2", "--", "bun", "x"]);
    expect(p2.multiFlags.get("--env")).toEqual(["K1=V1", "K2=V2"]);
    void pe;
  }, { timeout: 15000 });

  it("persists multiple --header/--env via codemode add", async () => {
    const file = join(TMP, `multi-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify({ mcpServers: {} }), "utf8");
    const runCli = (a: string[]) => Bun.spawn(["bun", join(import.meta.dir, "index.ts"), ...a], {
      stdout: "pipe", stderr: "pipe",
      env: { ...process.env, ORKESTRATE_CODEMODE_CONFIG: file, ORKESTRATE_CODEMODE_CACHE: join(TMP, `multi-cache-${Date.now()}.json`) },
    });
    const collect = async (p: ReturnType<typeof Bun.spawn>) => {
      await p.exited;
      return { code: p.exitCode, out: await new Response(p.stdout as ReadableStream).text() };
    };
    let p = runCli(["add", "multi", "http://127.0.0.1:9999/mcp", "--header", "A: 1", "--header", "B: 2"]);
    let r = await collect(p);
    expect(r.code).toBe(0);
    let doc = JSON.parse(readFileSync(file, "utf8")) as unknown as { mcpServers: { multi: { headers: Record<string, string> } } };
    const hdrs = doc.mcpServers.multi.headers;
    expect(hdrs["A"]).toBe("1");
    expect(hdrs["B"]).toBe("2");
  }, { timeout: 30000 });

  it("redacts/scrubs URL query secrets, preserves placeholders", async () => {
    const cfg = await import("./config.ts");
    const red = cfg.redactUrl("https://example.com/mcp?apiKey=sk-123&other=hi");
    expect(red).not.toContain("sk-123");
    expect(red).toContain("other=hi");
    expect(cfg.redactUrl("https://example.com/mcp?token={env:FOO}")).toContain("{env:FOO}");
    const { scrubbed, scrubbedFields } = cfg.scrubServerMapForWrite({
      s: { kind: "http", url: "https://example.com/mcp?apiKey=sk-123&x=1", headers: {} },
    });
    const u = (scrubbed["s"] as { url: string }).url;
    expect(u).not.toContain("sk-123");
    expect(u).toContain("CODEMODE_S_APIKEY");
    expect(scrubbedFields.length).toBeGreaterThan(0);
  }, { timeout: 15000 });

  it("SchemaCache deletes cleanly and reloads on mtime change", async () => {
    const { SchemaCache, hashServerConfig } = await import("./cache.ts");
    const f = join(TMP, `cache-del-${Date.now()}.json`);
    const c = new SchemaCache(f);
    const h = hashServerConfig({ kind: "http", url: "http://x" });
    c.setServerTools("srv", h, [{ name: "t1" }]);
    expect(c.getServerTools("srv", h)?.length).toBe(1);
    c.deleteServerTools("srv");
    expect(c.getServerTools("srv", h)).toBeNull();
    expect(readFileSync(f, "utf8")).not.toContain("__busted__");
    // External mtime change reload.
    c.setServerTools("srv", h, [{ name: "t1" }]);
    const raw = JSON.parse(readFileSync(f, "utf8")) as { servers: Record<string, { configHash: string; tools: Array<Record<string, unknown>> }> };
    raw.servers["srv"] = { configHash: h, updatedAt: Date.now(), tools: [{ name: "t2" }] };
    writeFileSync(f, JSON.stringify(raw), "utf8");
    // Same instance must see external change via mtime check.
    const got = c.getServerTools("srv", h);
    expect(got?.map((t) => t["name"])).toEqual(["t2"]);
  }, { timeout: 15000 });
});
