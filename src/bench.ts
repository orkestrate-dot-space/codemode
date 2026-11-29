// src/bench.ts — honest, Rivet-grade benchmark + real AX showcase.
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactHeaders } from "./config.ts";

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[i]!;
}

// Deterministic order generator (LCG) — identical in worker + host.
// ~140 bytes/order x 20000 ≈ 2.7MiB JSON.
const GEN = `
let __s = 123456789;
const __rnd = () => (__s = (__s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const __regions = ["north", "south", "east", "west"];
const __cats = ["books", "games", "music", "film", "tools", "food", "pets", "toys"];
const __orders = [];
for (let i = 0; i < 20000; i++) {
  __orders.push({ id: i, customer: "cust_" + Math.floor(__rnd() * 5000), region: __regions[Math.floor(__rnd() * 4)], category: __cats[Math.floor(__rnd() * 8)], amount: Math.floor(__rnd() * 10000) / 100, qty: 1 + Math.floor(__rnd() * 5), note: "order-" + i + "-rivet-grade-benchmark-payload" });
}
const __json = JSON.stringify(__orders);
const orders = JSON.parse(__json);
`;

function hostGenOrders(): Array<{ id: number; customer: string; region: string; category: string; amount: number; qty: number; note: string }> {
  let s = 123456789;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const regions = ["north", "south", "east", "west"];
  const cats = ["books", "games", "music", "film", "tools", "food", "pets", "toys"];
  const orders: Array<{ id: number; customer: string; region: string; category: string; amount: number; qty: number; note: string }> = [];
  for (let i = 0; i < 20000; i++) {
    orders.push({ id: i, customer: "cust_" + Math.floor(rnd() * 5000), region: regions[Math.floor(rnd() * 4)]!, category: cats[Math.floor(rnd() * 8)]!, amount: Math.floor(rnd() * 10000) / 100, qty: 1 + Math.floor(rnd() * 5), note: "order-" + i + "-rivet-grade-benchmark-payload" });
  }
  return JSON.parse(JSON.stringify(orders)) as typeof orders;
}

function checksum(groups: Array<Record<string, unknown>>): string {
  const norm = [...groups]
    .map((g) => ({ region: String(g["region"] ?? g["group"] ?? "?"), count: Number(g["count"] ?? 0), sum: Number(g["sum"] ?? 0) }))
    .sort((a, b) => (a.region < b.region ? -1 : 1));
  const total = norm.reduce((n, g) => n + g.sum, 0);
  const count = norm.reduce((n, g) => n + g.count, 0);
  return `regions=${norm.map((g) => `${g.region}:${g.count}x$${g.sum.toFixed(2)}`).join(",")}|total=${total.toFixed(2)}|n=${count}`;
}

export async function runBench(): Promise<void> {
  console.log("# codemode bench — latency, speedups, tokens, AX showcase\n");
  const dir = join(tmpdir(), `codemode-bench-${process.pid}`);
  mkdirSync(dir, { recursive: true });

  // Mock downstream server (concurrent dispatch).
  const stdioPath = join(dir, "mock.mjs");
  writeFileSync(stdioPath, `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DELAY = Number(process.env.COLD_DELAY_MS ?? "0");
let __count = 0;
const tools = [
  { name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "slow_read", inputSchema: { type: "object", properties: { ms: { type: "number" } } }, annotations: { readOnlyHint: true } },
  { name: "slow_write", inputSchema: { type: "object", properties: { ms: { type: "number" } } } },
  { name: "count", inputSchema: { type: "object", properties: { step: { type: "string" } } } },
  { name: "add", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, annotations: { readOnlyHint: true } },
];
async function handleLine(line, respond) {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method?.startsWith("notifications/")) return;
  if (m.method === "initialize") {
    if (DELAY) await sleep(DELAY);
    respond(m.id, { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "bench", version: "0" } });
  }
  else if (m.method === "tools/list") respond(m.id, { tools });
  else if (m.method === "tools/call") {
    const { name, arguments: a } = m.params ?? {};
    if (name === "echo") respond(m.id, { structuredContent: { text: a?.text ?? null } });
    else if (name === "add") respond(m.id, { structuredContent: { sum: (a?.a ?? 0) + (a?.b ?? 0) } });
    else if (name === "count") { __count++; respond(m.id, { structuredContent: { count: __count } }); }
    else if (name === "slow_read") { await sleep(Number(a?.ms ?? 100)); respond(m.id, { structuredContent: { slept: Number(a?.ms ?? 100) } }); }
    else if (name === "slow_write") { await sleep(Number(a?.ms ?? 100)); respond(m.id, { structuredContent: { slept: Number(a?.ms ?? 100) } }); }
    else respond(m.id, { content: [{ type: "text", text: "unknown" }], isError: true });
  } else respond(m.id, {});
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c; let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    void handleLine(line, (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"));
  }
});
`, "utf8");

  const cachePath = join(dir, "schemas.json");
  process.env.ORKESTRATE_CODEMODE_CACHE = cachePath;
  const { resetDefaultCache } = await import("./cache.ts");
  resetDefaultCache(cachePath);
  const { McpPool } = await import("./client.ts");
  const { WorkerPoolSandbox } = await import("./sandbox.ts");
  const pool = new McpPool({ bench: { kind: "stdio", command: "bun", args: [stdioPath], env: {} } }, {});
  const sandbox = new WorkerPoolSandbox({ pool });
  await sandbox.ready();

  const time = async (fn: () => Promise<unknown>, iters: number): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      await fn();
      out.push(performance.now() - t0);
    }
    return out.sort((a, b) => a - b);
  };

  // 1. Warm `return 1 + 1` latency: sandbox vs bare psychoscript.
  const trivial = await time(() => sandbox.execute({ code: `return 1 + 1;` }), 100);
  console.log(`1) warm return 1+1 via WorkerPoolSandbox (n=100): median ${quantile(trivial, 0.5).toFixed(2)}ms / p95 ${quantile(trivial, 0.95).toFixed(2)}ms`);
  const { Runtime } = await import("psychoscript");
  const bare = Runtime.make({ globals: () => ({}) });
  const b0: number[] = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    await bare.execute(`return 1 + 1;`);
    b0.push(performance.now() - t0);
  }
  b0.sort((a, b) => a - b);
  console.log(`   bare psychoscript (no worker, n=100): median ${quantile(b0, 0.5).toFixed(2)}ms / p95 ${quantile(b0, 0.95).toFixed(2)}ms`);

  // 2. Host tool-call round-trip.
  await pool.callTool("bench", "echo", { text: "warm" });
  const tCall0 = performance.now();
  const N_CALLS = 1000;
  for (let i = 0; i < N_CALLS; i++) await pool.callTool("bench", "echo", { text: "x" });
  const callMs = performance.now() - tCall0;
  console.log(`2) host tool-call round-trip echo x${N_CALLS}: ${(callMs / N_CALLS * 1000).toFixed(1)}us/call (${callMs.toFixed(0)}ms total)`);

  // 3. Rivet-grade 20k-order JSON parse + group-by, checksum-verified x3.
  console.log(`3) 20k orders (~2-3MB JSON) parse + group-by region:`);
  const plainLoop = `
${GEN}
const __by = {};
for (const r of orders) { const k = r.region; __by[k] = __by[k] ?? { count: 0, sum: 0 }; __by[k].count++; __by[k].sum += r.amount; }
return Object.entries(__by).sort(([a],[b]) => a < b ? -1 : 1).map(([region, x]) => ({ region, count: x.count, sum: x.sum }));
`;
  const tA = performance.now();
  const resA = await sandbox.execute({ code: plainLoop, timeoutMs: 30000 });
  const msA = performance.now() - tA;
  const sumA = checksum(resA.value as Array<Record<string, unknown>>);
  console.log(`   (a) psychoscript worker pure JS loop: ${msA.toFixed(0)}ms checksum ${sumA.slice(0, 120)}...`);

  const tB = performance.now();
  const resB = await sandbox.execute({
    code: `${GEN}\nreturn mcp.query(orders, { groupBy: "region", sum: "amount", count: true, sortBy: "region" });`,
    timeoutMs: 30000,
  });
  const msB = performance.now() - tB;
  const sumB = checksum(resB.value as Array<Record<string, unknown>>);
  console.log(`   (b) psychoscript worker host mcp.query: ${msB.toFixed(0)}ms checksum ${sumB.slice(0, 120)}...`);

  const tC = performance.now();
  const hostOrders = hostGenOrders();
  const by: Record<string, { count: number; sum: number }> = {};
  for (const r of hostOrders) {
    const k = r.region;
    by[k] = by[k] ?? { count: 0, sum: 0 };
    by[k]!.count++;
    by[k]!.sum += r.amount;
  }
  const groupsC = Object.entries(by).sort(([a], [b]) => (a < b ? -1 : 1)).map(([region, x]) => ({ region, count: x.count, sum: x.sum }));
  const msC = performance.now() - tC;
  const sumC = checksum(groupsC as Array<Record<string, unknown>>);
  console.log(`   (c) host Bun native baseline: ${msC.toFixed(0)}ms checksum ${sumC.slice(0, 120)}...`);
  const match = sumA === sumB && sumB === sumC;
  console.log(`   checksums identical across all 3: ${match ? "YES" : "NO (BUG)"} (${(Buffer.byteLength(JSON.stringify(hostOrders), "utf8") / 1024 / 1024).toFixed(2)}MiB JSON)`);
  if (!match) throw new Error("checksum mismatch in Rivet-grade aggregate");

  // 4. AST auto-parallel vs mutating sequential.
  const parCode = `const a = await mcp.bench.slow_read({ms: 100});\nconst b = await mcp.bench.slow_read({ms: 100});\nconst c = await mcp.bench.slow_read({ms: 100});\nreturn [a.slept, b.slept, c.slept];`;
  await sandbox.execute({ code: `return await mcp.bench.echo({text: "warm"});` });
  const tP0 = performance.now();
  const rP = await sandbox.execute({ code: parCode, timeoutMs: 15000 });
  const msP = performance.now() - tP0;
  const seqCode = `const a = await mcp.bench.slow_write({ms: 100});\nconst b = await mcp.bench.slow_write({ms: 100});\nconst c = await mcp.bench.slow_write({ms: 100});\nreturn [a.slept, b.slept, c.slept];`;
  const tS0 = performance.now();
  const rS = await sandbox.execute({ code: seqCode, timeoutMs: 15000 });
  const msS = performance.now() - tS0;
  console.log(`4) AST auto-parallel 3x100ms readonly: ${msP.toFixed(0)}ms (parallelized=${rP.parallelizedCount}) vs 3x100ms mutating sequential: ${msS.toFixed(0)}ms (parallelized=${rS.parallelizedCount}) -> ~${(msS / Math.max(1, msP)).toFixed(1)}x`);

  // 5. Non-blocking pre-warm overlap.
  // Cache survives connection reaps: warm up, let the idle reaper drop
  // conns (tool-list cache persists), then a warm-line1 + cold-line2 script
  // overlaps the cold 400ms boot with the warm 150ms call.
  const { McpPool: P2 } = await import("./client.ts");
  const { WorkerPoolSandbox: S2 } = await import("./sandbox.ts");
  const pool2 = new P2({
    warm: { kind: "stdio", command: "bun", args: [stdioPath], env: {} },
    cold: { kind: "stdio", command: "bun", args: [stdioPath], env: { COLD_DELAY_MS: "400" } },
  }, { idleMs: 200 });
  const sandbox2 = new S2({ pool: pool2 });
  await sandbox2.ready();
  await sandbox2.execute({ code: `return await mcp.warm.slow_read({ms: 10});` });
  await sandbox2.execute({ code: `return await mcp.cold.slow_read({ms: 10});` });
  await new Promise((r) => setTimeout(r, 700)); // let reaper drop conns; cache survives
  const preCode = `const a = await mcp.warm.slow_read({ms: 150});\nconst b = await mcp.cold.slow_read({ms: 50});\nreturn [a.slept, b.slept];`;
  const tPre0 = performance.now();
  await sandbox2.execute({ code: preCode, timeoutMs: 15000 });
  const msPre = performance.now() - tPre0;
  console.log(`5) non-blocking pre-warm (warm 150ms line1 + cold 400ms boot + 50ms call): ${msPre.toFixed(0)}ms overlapped (serial would be ~600ms) -> ~${(600 / Math.max(1, msPre)).toFixed(2)}x`);
  await sandbox2.close();
  await pool2.closeAll();

  // 6. Process RSS.
  const rssMiB = process.memoryUsage().rss / 1024 / 1024;
  console.log(`6) process RSS: ${rssMiB.toFixed(1)}MiB`);

  // 7. Token savings + harness scan.
  const { buildExecuteDescription, compareTokens } = await import("./catalog.ts");
  const bigServers: Record<string, { tools: { name: string; description?: string; inputSchema?: unknown }[] }> = {};
  for (let s = 0; s < 10; s++) {
    const tools: { name: string; description?: string; inputSchema?: unknown }[] = [];
    for (let t = 0; t < 10; t++) {
      tools.push({
        name: `tool_${t}`,
        description: `Does thing ${t} on server ${s} with many detailed parameters and a long explanation of behavior, edge cases, and examples.`,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "The query string" },
            limit: { type: "number" },
            verbose: { type: "boolean" },
            filter: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["query"],
        },
      });
    }
    bigServers[`server_${s}`] = { tools };
  }
  const rawText = JSON.stringify(bigServers);
  const compact = buildExecuteDescription(bigServers);
  const cmp = compareTokens(rawText, compact);
  console.log(`7) token savings (100 tools): raw ~${cmp.raw} tok -> codemode ~${cmp.codemode} tok (saved ~${cmp.saved}, ratio ${cmp.ratio.toFixed(2)})`);
  const { importFromHarness } = await import("./config.ts");
  const found = importFromHarness("auto");
  const foundNames = Object.keys(found);
  let redactedLeak = false;
  let httpCount = 0;
  let stdioCount = 0;
  for (const n of foundNames) {
    const c = found[n]!;
    if (c.kind === "http") {
      httpCount++;
      const red = redactHeaders(c.headers ?? {});
      const blob = JSON.stringify(red);
      if (/sk-|secret|token/i.test(blob) && !/\{env:|redacted/i.test(blob)) redactedLeak = true;
    } else {
      stdioCount++;
      const env = (c as { env?: Record<string, string> }).env ?? {};
      for (const [k, v] of Object.entries(env)) {
        if (/key|token|secret|password|auth/i.test(k) && v && !/\{env:|\$\{|redacted/i.test(v)) redactedLeak = true;
      }
    }
  }
  console.log(`   local harness scan: ${foundNames.length} servers (${httpCount} http, ${stdioCount} stdio); literal-secret leak: ${redactedLeak ? "YES (BUG)" : "none"}`);

  // 8. Honest AX showcase.
  console.log("\n8) AX showcase (all real):");
  const before = await sandbox.execute({ code: `return await mcp.schema("bench", "count");` });
  console.log(`   mcp.schema("bench","count") BEFORE call: ${JSON.stringify(before.value).slice(0, 200)}`);
  await sandbox.execute({ code: `return await mcp.bench.count({step: "ax"});` });
  const after = await sandbox.execute({ code: `return await mcp.schema("bench", "count");` });
  console.log(`   mcp.schema("bench","count") AFTER 1 call: ${JSON.stringify(after.value).slice(0, 300)}`);
  try {
    const { getDefaultCache: __gdc, renderStructuralTypeToTs: __render } = await import("./cache.ts");
    const __obs = __gdc().getObserved("bench", "count");
    if (__obs) console.log(`   inferred TS return type: ${__render(__obs)}`);
  } catch { /* ignore */ }
  const rTs = await sandbox.execute({ code: `// TS annotations tolerated\nconst xs: number[] = [1, 2, 3];\nconst r = await mcp.bench.add({a: 1, b: 2});\nreturn { n: xs.length, sum: (r as { sum: number }).sum };` });
  console.log(`   TS tolerance + auto-unwrap: ${JSON.stringify(rTs.value)}`);
  try {
    await sandbox.execute({ code: `return await mcp.bench.ehco({text: "x"});` });
  } catch (e) {
    console.log(`   self-correcting typo diagnostic: ${String((e as Error).message).slice(0, 200)}`);
  }
  try {
    await sandbox.execute({ code: `const r = await mcp.bench.add({a: 1, b: 2});\nreturn (r as { sum: number }).sum + missingVar;` });
  } catch (e) {
    console.log(`   TypeError + recent shapes: ${String((e as Error).message).slice(0, 300)}`);
  }
  const tCrash0 = performance.now();
  let cp = "";
  try {
    await sandbox.execute({ code: `await mcp.bench.count({step: "crash"});\nthrow new Error("boom-line-2");` });
  } catch (e) {
    cp = String((e as Record<string, unknown>)["checkpoint"] ?? "");
  }
  const tReplay0 = performance.now();
  const rReplay = await sandbox.execute({ code: `const c = await mcp.bench.count({step: "crash"});\nreturn c.count;`, checkpoint: cp });
  const msReplay = performance.now() - tReplay0;
  const totalCrash = performance.now() - tCrash0;
  const probe = await pool.callTool("bench", "count", { step: "probe" }) as { count: number };
  console.log(`   crash + checkpoint replay: side-effect counter=${probe.count} replayedCount=${rReplay.replayedCount} replay ${msReplay.toFixed(0)}ms total ${totalCrash.toFixed(0)}ms cp=${cp.slice(0, 20)}...`);

  await sandbox.close();
  await pool.closeAll();
  console.log("\nbench done.");
}

if (import.meta.main) {
  await runBench();
}
