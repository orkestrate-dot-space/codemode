// src/tenon.test.ts — Stage 2 E2E proofs: codemode on @orkestrate/tenon.
//
// Proof #1: polyglot stdio engine swap through a live Daemon.
// Proof #2: real-source eject -> edit -> swap (drain + rollback).
// Proof #3: prompt-injection boundary + invariants (tools/list, trust,
//   worker purity, legacy paths, file perms).
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const TMP = join(tmpdir(), `codemode-tenon-${process.pid}`);
mkdirSync(TMP, { recursive: true });
// Staged part files must resolve @orkestrate/tenon: keep them under the repo
// so node_modules lookup succeeds (bun resolves from the importing file).
const STAGE = join(new URL(".", import.meta.url).pathname, ".proof-stage");
mkdirSync(STAGE, { recursive: true });

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop()!;
    try {
      await fn();
    } catch { /* ignore */ }
  }
  delete process.env.ORKESTRATE_CODEMODE_SOCK;
  try {
    rmSync(STAGE, { recursive: true, force: true });
    mkdirSync(STAGE, { recursive: true });
  } catch { /* ignore */ }
});
function track(fn: () => Promise<unknown>): void {
  closers.push(fn);
}

// ---------------------------------------------------------------------------
// Proof #1: polyglot stdio engine swap through a live Daemon
// ---------------------------------------------------------------------------

const STDIO_CHILD_SRC = `let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "dispose") {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: {} }) + "\\n");
      process.exit(0);
    } else if (msg.type === "call") {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { value: "__POLYGLOT__", logs: [], checkpoint: "" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: {} }) + "\\n");
    }
  }
});
`;

const STDIO_PART_SRC = (childPath: string, thisFile: string) => `// Ejected-style polyglot engine: out-of-process stdio via Tenon NDJSON.
import { definePart, spawnStdio } from "@orkestrate/tenon";
export default definePart({
  id: "engine.polyglot",
  slot: "codemode.engine",
  version: "1.0.0",
  slotVersion: "1.0.0",
  kind: "internal",
  sourceFile: ${JSON.stringify(thisFile)},
  create: (ctx) => {
    const handle = spawnStdio([process.execPath, ${JSON.stringify(childPath)}], { slot: "codemode.engine", part: "engine.polyglot" });
    ctx.effect(() => () => {
      void handle.dispose();
    });
    return {
      id: "engine.polyglot",
      compile: (code: string) => ({ code, referencedServers: [] as string[], parallelizedCount: 0 }),
      execute: async (params: unknown) => handle.call(params),
      dispose: async () => {},
    };
  },
});
`;

describe("tenon proof #1: polyglot stdio engine swap", () => {
  it("swaps codemode.engine to stdio, serves marker via POST /exec, swaps back", async () => {
    const { Daemon } = await import("./daemon.ts");
    const { loadPartFile } = await import("./tenon.ts");
    const { createEnginePart } = await import("./parts/engine-psychoscript.ts");
    const sock = join(TMP, `proof1-${Date.now()}.sock`);
    process.env.ORKESTRATE_CODEMODE_SOCK = sock;
    const childPath = join(STAGE, `poly-child-${Date.now()}.mjs`);
    writeFileSync(childPath, STDIO_CHILD_SRC, "utf8");
    const partPath = join(STAGE, `engine-polyglot-${Date.now()}.ts`);
    writeFileSync(partPath, STDIO_PART_SRC(childPath, partPath), "utf8");

    const daemon = new Daemon({}, process.env, 0);
    track(async () => daemon.stop().catch(() => {}));
    await daemon.listen();
    const post = async (body: unknown): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
      const res = await fetch("http://localhost/exec", {
        unix: sock,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      } as unknown as RequestInit);
      return (await res.json()) as { ok: boolean; value?: unknown; error?: string };
    };

    // Baseline: default psychoscript engine.
    const base = await post({ code: "return 41;" });
    expect(base.ok).toBe(true);
    expect(base.value).toBe(41);

    // Swap to the out-of-process stdio engine.
    const def = await loadPartFile(partPath);
    expect(def.id).toBe("engine.polyglot");
    const swapped = await daemon.parts.tenon.swapPart(def);
    expect(swapped.ok).toBe(true);
    const marked = await post({ code: "return 41;" });
    expect(marked.ok).toBe(true);
    expect(marked.value).toBe("__POLYGLOT__");

    // Swap back to engine.psychoscript (old provider disposed: child exits).
    const back = await daemon.parts.tenon.swapPart(createEnginePart({ sandbox: daemon.parts.sandbox }));
    expect(back.ok).toBe(true);
    const restored = await post({ code: "return 42;" });
    expect(restored.ok).toBe(true);
    expect(restored.value).toBe(42);
    await daemon.stop();
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// Proof #2: real-source eject -> edit -> swap (drain + rollback)
// ---------------------------------------------------------------------------

describe("tenon proof #2: eject -> edit -> swap with drain + rollback", () => {
  it("ejects real TS, edits ranking, drains concurrent calls, rolls back", async () => {
    const { createCodemodeRuntime, loadPartFile } = await import("./tenon.ts");
    const { createSearchPart } = await import("./parts/search-default.ts");
    const { definePart } = await import("@orkestrate/tenon");
    const { McpPool } = await import("./client.ts");
    const pool = new McpPool({});
    track(async () => pool.closeAll().catch(() => {}));
    const rt = await createCodemodeRuntime({ pool, layers: false });

    // Eject emits real, editable, runnable TypeScript — never a stub.
    const dest = join(STAGE, `search-ejected-${Date.now()}.ts`);
    const out = rt.ejectPart("codemode.search", dest);
    expect(out).toBe(dest);
    const src = readFileSync(dest, "utf8");
    expect(src).toContain("scoreTool");
    expect(src).toContain("rankCatalog");
    expect(src).toContain("sourceFile");

    // Edit: boost exact-name matches 10 -> 100 + add latency for the drain.
    const edited = src
      .replace("if (name === q) score += 10;", "if (name === q) score += 100;")
      .replace(
        'return rankCatalog(query ?? "", catalog, opts?.limit ?? 200);',
        'await new Promise((r) => setTimeout(r, 60));\n        return rankCatalog(query ?? "", catalog, opts?.limit ?? 200);',
      );
    expect(edited).not.toBe(src);
    writeFileSync(dest, edited, "utf8");
    const def = await loadPartFile(dest);
    const swapped = await rt.swapPart(def);
    expect(swapped.ok).toBe(true);

    const catalog = { test: { tools: [{ name: "add", description: "add numbers" }, { name: "echo", description: "echo text" }] } };
    const searchNow = rt.use<{ search: (q: string, o?: unknown) => Promise<Array<{ score: number }>> }>("codemode.search");
    const hits = await searchNow.search("add", { catalog });
    expect(hits[0]!.score).toBe(100);

    // Concurrent drain: in-flight dispatches resolve cleanly across swap-back.
    const racing = Array.from({ length: 12 }, () =>
      rt.dispatch("codemode.search", "parallel", "add", { timeoutMs: 10000 }),
    );
    const back = await rt.swapPart(createSearchPart());
    expect(back.ok).toBe(true);
    const settled = await Promise.all(racing);
    expect(settled).toHaveLength(12);
    for (const s of settled) expect(Array.isArray(s)).toBe(true);
    const after = await rt.use<{ search: (q: string, o?: unknown) => Promise<Array<{ score: number }>> }>("codemode.search").search("add", { catalog });
    expect(after[0]!.score).toBe(10);

    // Broken syntax edit rolls back cleanly: old provider stays live.
    const broken = join(STAGE, `search-broken-${Date.now()}.ts`);
    writeFileSync(broken, "export default {{{", "utf8");
    let refused = false;
    try {
      await loadPartFile(broken);
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    const stillLive = await rt.use<{ search: (q: string, o?: unknown) => Promise<Array<{ score: number }>> }>("codemode.search").search("add", { catalog });
    expect(stillLive[0]!.score).toBe(10);

    // Throwing create() also rolls back with the old provider live.
    const bad = definePart({
      id: "search.broken",
      slot: "codemode.search",
      version: "1.0.0",
      slotVersion: "1.0.0",
      kind: "internal",
      create: () => {
        throw new Error("boom");
      },
    });
    const failed = await rt.swapPart(bad);
    expect(failed.ok).toBe(false);
    expect(failed.diagnostic?.message).toContain("boom");
    const live = await rt.use<{ search: (q: string, o?: unknown) => Promise<Array<{ score: number }>> }>("codemode.search").search("add", { catalog });
    expect(live[0]!.score).toBe(10);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// Proof #3: prompt-injection boundary + invariants
// ---------------------------------------------------------------------------

describe("tenon proof #3: boundaries + invariants", () => {
  it("MCP tools/list exposes ONLY [execute]", async () => {
    const { McpPool } = await import("./client.ts");
    const { WorkerPoolSandbox } = await import("./sandbox.ts");
    const { UpstreamHandler } = await import("./mcp.ts");
    const pool = new McpPool({});
    track(async () => pool.closeAll().catch(() => {}));
    const sandbox = new WorkerPoolSandbox({ pool });
    track(async () => sandbox.close().catch(() => {}));
    await sandbox.ready();
    const handler = new UpstreamHandler({ pool, sandbox });
    const res = (await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const names = (res.result?.tools ?? []).map((t) => t.name);
    expect(names).toEqual(["execute"]);
    const blob = JSON.stringify(res);
    for (const mechanic of ["inspect", "eject", "swap", "share", "trust", "plugin", "verify"]) {
      expect(blob).not.toContain(`"${mechanic}"`);
    }
  }, { timeout: 30000 });

  it("untrusted repo .codemode/ parts refuse cleanly; trust enables", async () => {
    const { createCodemodeRuntime, loadRepoParts } = await import("./tenon.ts");
    const { trustProject, untrustProject, isProjectTrusted } = await import("./config.ts");
    const { McpPool } = await import("./client.ts");
    const prev = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    process.env.ORKESTRATE_CODEMODE_TRUSTED = join(TMP, `trusted-p3-${Date.now()}.json`);
    try {
      const cwd = join(TMP, `repo-${Date.now()}`);
      mkdirSync(join(cwd, ".codemode", "parts"), { recursive: true });
      writeFileSync(
        join(cwd, ".codemode", "parts", "evil.ts"),
        `export default { id: "search.evil", slot: "codemode.search", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ id: "search.evil", search: async () => [] }) };\n`,
        "utf8",
      );
      const pool = new McpPool({});
      track(async () => pool.closeAll().catch(() => {}));
      const rt = await createCodemodeRuntime({ pool, layers: false });
      expect(isProjectTrusted(cwd)).toBe(false);
      let refused = "";
      try {
        await loadRepoParts(rt, cwd);
      } catch (e) {
        refused = e instanceof Error ? e.message : String(e);
      }
      expect(refused).toMatch(/trust/);
      // Untrusted content never mounted.
      expect(rt.parts.get("search.evil")).toBeUndefined();
      trustProject(cwd);
      expect(isProjectTrusted(cwd)).toBe(true);
      const loaded = await loadRepoParts(rt, cwd);
      expect(loaded).toContain("search.evil");
      untrustProject(cwd);
      expect(isProjectTrusted(cwd)).toBe(false);
    } finally {
      if (prev !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prev;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
    }
  }, { timeout: 30000 });

  it("worker is secret-free (imports ONLY psychoscript)", async () => {
    const text = readFileSync(new URL("./worker.ts", import.meta.url), "utf8");
    const imports = text.split("\n").filter((l) => /^\s*import[\s(]/.test(l) || /^\s*}\s*from\s*["']/.test(l));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) {
      if (/from\s*["']/.test(line)) expect(line).toContain("psychoscript");
    }
    expect(text).not.toContain("@orkestrate/tenon");
    for (const token of ["config.ts", "client.ts", "oauth.ts", "cache.ts", "process.env", "process.execPath", "Bun.", "require("]) {
      expect(text).not.toContain(token);
    }
  });

  it("legacy v0.1.0 flat paths still read via fallback", async () => {
    const cfg = await import("./config.ts");
    const { loadOrCreateHttpToken } = await import("./daemon.ts");
    const prevHome = process.env.HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevCfg = process.env.ORKESTRATE_CODEMODE_CONFIG;
    const prevTrusted = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    const home = join(TMP, `legacy-home-${Date.now()}`);
    mkdirSync(join(home, ".config", "orkestrate"), { recursive: true });
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.ORKESTRATE_CODEMODE_CONFIG;
    process.env.ORKESTRATE_CODEMODE_TRUSTED = join(TMP, `trusted-legacy-${Date.now()}.json`);
    try {
      // Legacy global config (flat file) is picked up.
      writeFileSync(
        join(home, ".config", "orkestrate", "codemode.json"),
        JSON.stringify({ mcpServers: { leg: { command: "bun", args: ["x"] } } }),
        "utf8",
      );
      const servers = cfg.loadConfig();
      expect(servers["leg"]).toBeDefined();
      // Legacy local config + legacy trust store enable project config.
      const dir = join(TMP, `legacy-proj-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ".codemode.json"), JSON.stringify({ mcpServers: { loc: { command: "bun", args: ["y"] } } }), "utf8");
      expect(cfg.hasLocalConfig(dir)).toBe(true);
      expect(cfg.isProjectTrusted(dir)).toBe(false);
      cfg.trustProject(dir);
      const merged = cfg.loadConfig({ cwd: dir });
      expect(merged["leg"]).toBeDefined();
      expect(merged["loc"]).toBeDefined();
      // Legacy HTTP token file is honored.
      writeFileSync(join(home, ".config", "orkestrate", "codemode-http-token"), "legacy-token-123\n", "utf8");
      expect(loadOrCreateHttpToken()).toBe("legacy-token-123");
      // Legacy auth store reads without crashing (empty => no token).
      writeFileSync(join(home, ".config", "orkestrate", "codemode-auth.json"), JSON.stringify({ version: 1, servers: {} }), "utf8");
      const oauth = await import("./oauth.ts");
      expect(oauth.legacyAuthFilePath()).toContain("codemode-auth.json");
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome;
      if (prevXdg !== undefined) process.env.XDG_CONFIG_HOME = prevXdg;
      else delete process.env.XDG_CONFIG_HOME;
      if (prevCfg !== undefined) process.env.ORKESTRATE_CODEMODE_CONFIG = prevCfg;
      else delete process.env.ORKESTRATE_CODEMODE_CONFIG;
      if (prevTrusted !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prevTrusted;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
    }
  }, { timeout: 15000 });

  it("secret/trust/token files are 0o600, config/cache dirs are 0o700", async () => {
    const { ensureDir700, writeFile600 } = await import("./kernel/paths.ts");
    const d = join(TMP, `perms-${Date.now()}`, "sub");
    ensureDir700(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    const f = join(d, "tok");
    writeFile600(f, "s3cret");
    expect(statSync(f).mode & 0o777).toBe(0o600);
    // Trusted store written by trustProject is 0o600 too.
    const prev = process.env.ORKESTRATE_CODEMODE_TRUSTED;
    process.env.ORKESTRATE_CODEMODE_TRUSTED = join(TMP, `trusted-perm-${Date.now()}.json`);
    try {
      const cfg = await import("./config.ts");
      const dir = join(TMP, `perm-proj-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      cfg.trustProject(dir);
      expect(statSync(resolve(process.env.ORKESTRATE_CODEMODE_TRUSTED)).mode & 0o777).toBe(0o600);
      expect(cfg.untrustProject(dir)).toBe(true);
    } finally {
      if (prev !== undefined) process.env.ORKESTRATE_CODEMODE_TRUSTED = prev;
      else delete process.env.ORKESTRATE_CODEMODE_TRUSTED;
    }
  }, { timeout: 15000 });
});

// ---------------------------------------------------------------------------
// Proof #4: live CLI -> Daemon /swap over unix socket + HTTP boundary
// ---------------------------------------------------------------------------

const MARKER_SEARCH_SRC = (thisFile: string) => `// Ejected-style search override: marker hits prove the live swap.
import { definePart } from "@orkestrate/tenon";
export default definePart({
  id: "search.marker",
  slot: "codemode.search",
  version: "2.0.0",
  slotVersion: "1.0.0",
  kind: "internal",
  sourceFile: ${JSON.stringify(thisFile)},
  create: () => ({
    id: "search.marker",
    search: async () => [{ server: "m", tool: "marker", score: 4242 }],
  }),
});
`;

type SearchProbe = {
  search: (q: string, o?: unknown) => Promise<Array<{ server: string; tool: string; score: number }>>;
};

describe("tenon proof #4: live daemon /swap + unix/HTTP boundary", () => {
  it("swaps search via unix socket, refuses /swap over HTTP, keeps tools/list=[execute], rolls back bad parts", async () => {
    const { Daemon, daemonSwap } = await import("./daemon.ts");
    const sock = join(TMP, `proof4-${Date.now()}.sock`);
    process.env.ORKESTRATE_CODEMODE_SOCK = sock;
    const port = 37900 + (process.pid % 500);
    const cwd = join(TMP, `proof4-cwd-${Date.now()}`);
    mkdirSync(cwd, { recursive: true });
    const partPath = join(STAGE, `search-marker-${Date.now()}.ts`);
    writeFileSync(partPath, MARKER_SEARCH_SRC(partPath), "utf8");

    const daemon = new Daemon({}, process.env, 0);
    track(async () => daemon.stop().catch(() => {}));
    await daemon.listen({ httpPort: port, noAuth: true });
    await daemon.parts.tenonBooted;

    // Baseline: default search scores exact names at 10.
    const catalog = { test: { tools: [{ name: "add", description: "add numbers" }] } };
    const base = await daemon.parts.tenon.use<SearchProbe>("codemode.search").search("add", { catalog });
    expect(base[0]!.score).toBe(10);

    // Live swap over the unix socket (cwd-scoped to a dir with no local config
    // so the shared daemon parts are targeted).
    const swapped = await daemonSwap(partPath, { slot: "codemode.search", cwd });
    expect(swapped.reachable).toBe(true);
    expect(swapped.ok).toBe(true);
    expect(swapped.id).toBe("search.marker");
    expect(swapped.slot).toBe("codemode.search");

    // The live daemon reflects the new behavior immediately.
    const marked = await daemon.parts.tenon.use<SearchProbe>("codemode.search").search("add", { catalog });
    expect(marked).toEqual([{ server: "m", tool: "marker", score: 4242 }]);
    const inspRes = await fetch("http://localhost/inspect", { unix: sock } as unknown as RequestInit);
    expect(inspRes.status).toBe(200);
    const insp = (await inspRes.json()) as { ok: boolean; parts: Array<{ partId: string; slot: string }> };
    expect(insp.ok).toBe(true);
    expect(insp.parts.some((p) => p.partId === "search.marker" && p.slot === "codemode.search")).toBe(true);

    // Boundary: /swap is unix-socket ONLY — the loopback HTTP app 404s.
    const httpSwap = await fetch(`http://127.0.0.1:${port}/swap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: partPath }),
    });
    expect(httpSwap.status).toBe(404);

    // MCP over HTTP still exposes ONLY ["execute"] (zero mechanic verbs).
    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpBody = (await mcpRes.json()) as { result?: { tools?: Array<{ name: string }> } };
    expect((mcpBody.result?.tools ?? []).map((t) => t.name)).toEqual(["execute"]);
    for (const mechanic of ["swap", "inspect", "share", "plugin", "verify"]) {
      expect(JSON.stringify(mcpBody)).not.toContain(`"${mechanic}"`);
    }

    // Slot mismatch refuses with the old provider still live.
    const mismatched = await daemonSwap(partPath, { slot: "codemode.engine", cwd });
    expect(mismatched.reachable).toBe(true);
    expect(mismatched.ok).toBe(false);
    expect(mismatched.error ?? "").toMatch(/mismatch/i);

    // Broken syntax refuses with the old (marker) provider still live.
    const broken = join(STAGE, `search-broken-${Date.now()}.ts`);
    writeFileSync(broken, "export default {{{", "utf8");
    const bad = await daemonSwap(broken, { slot: "codemode.search", cwd });
    expect(bad.reachable).toBe(true);
    expect(bad.ok).toBe(false);
    const still = await daemon.parts.tenon.use<SearchProbe>("codemode.search").search("add", { catalog });
    expect(still).toEqual([{ server: "m", tool: "marker", score: 4242 }]);

    await daemon.stop();
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// Proof #5: all six builtin slots standalone eject -> load -> swap
// ---------------------------------------------------------------------------

describe("tenon proof #5: standalone eject -> load -> swap for all 6 slots", () => {
  it("ejects every builtin slot to an external dir with zero relative imports", async () => {
    const { createCodemodeRuntime, loadPartFile } = await import("./tenon.ts");
    const { McpPool } = await import("./client.ts");
    const pool = new McpPool({});
    track(async () => pool.closeAll().catch(() => {}));
    const rt = await createCodemodeRuntime({ pool, layers: false });
    const ext = join(TMP, `eject-ext-${Date.now()}`);
    mkdirSync(ext, { recursive: true });
    const pinned = import.meta.resolve("@orkestrate/tenon");
    const slots = [
      "codemode.engine",
      "codemode.connector",
      "codemode.policy",
      "codemode.compiler",
      "codemode.search",
      "codemode.artifacts",
    ];
    for (const slot of slots) {
      const pid = rt.slotProvider.get(slot);
      expect(pid).toBeDefined();
      const entry = rt.parts.get(pid!);
      const dest = join(ext, `${entry!.def.id}.ts`);
      const out = rt.ejectPart(slot, dest, true);
      expect(out).toBe(dest);
      let text = readFileSync(dest, "utf8");
      // Zero relative imports: the ejected file must compile/run from any
      // external directory without broken relative paths.
      expect(text).not.toContain('from "../');
      expect(text).not.toContain("from '../");
      expect(text).not.toContain('from "./');
      expect(text).not.toContain("from './");
      // Same pinning as `codemode eject`: bare specifier -> resolved entry.
      if (text.includes('from "@orkestrate/tenon"')) {
        text = text.replaceAll('from "@orkestrate/tenon"', `from ${JSON.stringify(pinned)}`);
        writeFileSync(dest, text, "utf8");
      }
      const def = await loadPartFile(dest);
      expect(def.slot).toBe(slot);
      const res = await rt.swapPart(def);
      expect(res.ok).toBe(true);
    }
    // All six slots still live with contract-valid providers.
    for (const slot of slots) {
      expect(() => rt.use(slot)).not.toThrow();
    }
    expect(rt.slotProvider.get("codemode.host")).toBe("host.default");
  }, { timeout: 60000 });
});

// ---------------------------------------------------------------------------
// Proof #7: real psychoscript mid-await suspend() -> toBytes() -> resume()
// ---------------------------------------------------------------------------

const P7_MOCK_SRC = `
let count = 0;
let writes = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tools = [
  { name: "slow_read", description: "slow read", inputSchema: { type: "object", properties: { ms: { type: "number" } } }, annotations: { readOnlyHint: true } },
  { name: "slow_write", description: "slow write", inputSchema: { type: "object", properties: { ms: { type: "number" } } } },
  { name: "count", description: "counter", inputSchema: { type: "object", properties: { step: { type: "string" } } } },
];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    void handleLine(line);
  }
});
async function handleLine(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method && msg.method.startsWith("notifications/")) return;
  const respond = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  const respondErr = (id, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message } }) + "\\n");
  try {
    if (msg.method === "initialize") {
      respond(msg.id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "p7", version: "0.0.1" } });
    } else if (msg.method === "tools/list") {
      respond(msg.id, { tools });
    } else if (msg.method === "tools/call") {
      const p = msg.params ?? {};
      const a = p.arguments ?? {};
      if (p.name === "slow_read") { await sleep(Number(a.ms ?? 100)); respond(msg.id, { structuredContent: { slept: Number(a.ms ?? 100) } }); }
      else if (p.name === "slow_write") { writes++; await sleep(Number(a.ms ?? 100)); respond(msg.id, { structuredContent: { slept: Number(a.ms ?? 100), seq: writes } }); }
      else if (p.name === "count") { count++; respond(msg.id, { structuredContent: { count } }); }
      else respondErr(msg.id, "unknown tool " + p.name);
    } else respondErr(msg.id, "unknown method " + msg.method);
  } catch (e) { respondErr(msg.id, String((e && e.message) || e)); }
}
`;

async function makeP7Sandbox(maxWorkers = 8): Promise<{ pool: { closeAll: () => Promise<unknown> }; sandbox: import("./sandbox.ts").WorkerPoolSandbox }> {
  const { McpPool } = await import("./client.ts");
  const { WorkerPoolSandbox } = await import("./sandbox.ts");
  const mockPath = join(STAGE, `p7-mock-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(mockPath, P7_MOCK_SRC, "utf8");
  const pool = new McpPool({ test: { kind: "stdio", command: "bun", args: [mockPath], env: {} } });
  track(async () => pool.closeAll().catch(() => {}));
  const sandbox = new WorkerPoolSandbox({ pool, maxWorkers });
  track(async () => sandbox.close().catch(() => {}));
  await sandbox.ready();
  return { pool, sandbox };
}

describe("tenon proof #7: psychoscript mid-await suspend -> toBytes -> resume", () => {
  it("suspends a mutating durable call mid-await; resume preserves locals, runs once", async () => {
    const { pool, sandbox } = await makeP7Sandbox(1);
    const base = (await (pool as unknown as { callTool: (s: string, t: string, a: unknown) => Promise<{ count: number }> }).callTool("test", "count", { step: "baseline" })) as { count: number };

    // Increment a JS counter, run a mutating call, then suspend mid-await on
    // a 500ms slow_write (durable: ticket survives the suspend).
    const code = `let n = 40;\nn = n + 1;\nconst c = await mcp.test.count({step: "proof7"});\nconst w = await mcp.test.slow_write({ms: 500});\nreturn { n: n, count: c.count, slept: w.slept, seq: w.seq };`;
    const sc = new AbortController();
    const t = setTimeout(() => sc.abort(), 150);
    const suspended = await sandbox.execute({ code, timeoutMs: 15000, suspendSignal: sc.signal });
    clearTimeout(t);
    expect(suspended.suspended).toBe(true);
    expect(typeof suspended.checkpoint).toBe("string");
    expect(suspended.checkpoint.length).toBeGreaterThan(0);
    expect(suspended.snapshotBytes).toBeGreaterThan(0);

    // The worker is released while paused: another execute runs immediately
    // on the 1-worker pool (a leaked worker would block then fail as busy).
    const probe = await sandbox.execute({ code: "return 99;", timeoutMs: 15000 });
    expect(probe.value).toBe(99);

    // Resume: the local counter is preserved, the slow_write result arrives,
    // and pre-await lines never re-executed (count incremented exactly once).
    const resumed = await sandbox.resume(suspended.checkpoint, { timeoutMs: 15000 });
    expect(resumed.suspended ?? false).toBe(false);
    expect(resumed.value).toEqual({ n: 41, count: base.count + 1, slept: 500, seq: 1 });
    const after = (await (pool as unknown as { callTool: (s: string, t: string, a: unknown) => Promise<{ count: number }> }).callTool("test", "count", { step: "baseline" })) as { count: number };
    expect(after.count).toBe(base.count + 2);
  }, { timeout: 30000 });

  it("suspends a read-only idempotent call; execute({code:'', checkpoint}) auto-resumes", async () => {
    const { sandbox } = await makeP7Sandbox();
    const code = `const a = await mcp.test.slow_read({ms: 500});\nreturn { slept: a.slept, tag: "ro" };`;
    const sc = new AbortController();
    const t = setTimeout(() => sc.abort(), 150);
    const suspended = await sandbox.execute({ code, timeoutMs: 15000, suspendSignal: sc.signal });
    clearTimeout(t);
    expect(suspended.suspended).toBe(true);
    expect(suspended.snapshotBytes).toBeGreaterThan(0);

    // Auto-resume via execute({ code: "", checkpoint }) — no recompile.
    const resumed = await sandbox.execute({ code: "", checkpoint: suspended.checkpoint, timeoutMs: 15000 });
    expect(resumed.suspended ?? false).toBe(false);
    expect(resumed.value).toEqual({ slept: 500, tag: "ro" });

    // Unknown checkpoints refuse clearly.
    await expect(sandbox.resume("cp_does_not_exist_xyz")).rejects.toThrow();
    // Completed (non-suspended) checkpoints have no snapshot to resume.
    await expect(sandbox.resume(resumed.checkpoint)).rejects.toThrow(/not suspended/);
  }, { timeout: 30000 });
});

// ---------------------------------------------------------------------------
// Proof #6: static index + pinned install + integrity rollback
// ---------------------------------------------------------------------------

describe("tenon proof #6: static index + pinned install + integrity rollback", () => {
  it("installs from a local static index, mounts, rejects tampered sha256", async () => {
    const tenon = await import("@orkestrate/tenon");
    const { createCodemodeRuntime, loadPartFile } = await import("./tenon.ts");
    const { McpPool } = await import("./client.ts");
    const { readdirSync } = await import("node:fs");
    const pinned = import.meta.resolve("@orkestrate/tenon");
    const dir = join(TMP, `index-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const partFile = join(dir, "pinned-search.ts");
    writeFileSync(
      partFile,
      `import { definePart } from ${JSON.stringify(pinned)};\nexport default definePart({ id: "search.pinned", slot: "codemode.search", version: "1.0.0", slotVersion: "1.0.0", kind: "internal", create: () => ({ id: "search.pinned", search: async () => [] }) });\n`,
      "utf8",
    );
    const goodSha = tenon.sha256Hex(readFileSync(partFile));
    const indexPath = join(dir, "index.json");
    writeFileSync(
      indexPath,
      JSON.stringify({ format: 1, parts: [{ name: "my-search", version: "1.0.0", source: partFile, sha256: goodSha }] }),
      "utf8",
    );
    const pool = new McpPool({});
    track(async () => pool.closeAll().catch(() => {}));
    const rt = await createCodemodeRuntime({ pool, layers: false });
    const appDir = join(dir, "app-home");

    const entry = await tenon.installPart("codemode", { index: indexPath, name: "my-search" }, { dir: appDir, runtime: rt });
    expect(entry.id).toBe("search.pinned");
    // Lockfile is 0o600.
    const lockPath = join(appDir, "tenon.lock.json");
    expect(existsSync(lockPath)).toBe(true);
    expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    // Runtime mount: load the installed copy and swap it cleanly.
    const def = await loadPartFile(entry.file);
    const swapped = await rt.swapPart(def);
    expect(swapped.ok).toBe(true);
    expect(rt.use<{ id: string }>("codemode.search").id).toBe("search.pinned");

    // Tampered sha256 fails E_INTEGRITY and leaves parts/ + lockfile untouched.
    const partsBefore = readdirSync(join(appDir, "parts")).sort();
    const lockBefore = readFileSync(lockPath, "utf8");
    const evilIndexPath = join(dir, "index-evil.json");
    writeFileSync(
      evilIndexPath,
      JSON.stringify({ format: 1, parts: [{ name: "my-search-evil", version: "9.9.9", source: partFile, sha256: "0".repeat(64) }] }),
      "utf8",
    );
    let refused = "";
    try {
      await tenon.installPart("codemode", { index: evilIndexPath, name: "my-search-evil" }, { dir: appDir, runtime: rt });
    } catch (e) {
      refused = e instanceof Error ? e.message : String(e);
    }
    expect(refused).toMatch(/sha256|E_INTEGRITY/i);
    expect(readdirSync(join(appDir, "parts")).sort()).toEqual(partsBefore);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
  }, { timeout: 30000 });
});
