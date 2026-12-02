#!/usr/bin/env bun
// src/index.ts — codemode CLI (declarative help + strict flags + clean subcommands).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartDef, TenonRuntime } from "./tenon.ts";
// Frozen public plugin authoring surface (types + definePlugin only).
export * from "./sdk.ts";
import { ArtifactStore } from "./artifacts.ts";
import { buildExecuteDescription, compareTokens, estimateTokens, toolSignature } from "./catalog.ts";
import { McpPool } from "./client.ts";
import {
  hasUntrustedLocalConfig,
  importFromHarness,
  importFromOpencode,
  loadConfig,
  printHarnessConfig,
  redactHeaders,
  redactUrl,
  trustProject,
  untrustProject,
  type Harness,
  type ServerMap,
} from "./config.ts";
import { Daemon, daemonReachable, ensureDaemon, sockPath } from "./daemon.ts";
import { createHttpApp, serveStdio, UpstreamHandler } from "./mcp.ts";
import { WorkerPoolSandbox } from "./sandbox.ts";
import {
  VERSION,
  bold,
  cyan,
  dim,
  green,
  red,
  yellow,
  renderTable,
  findSpec,
  parseStrict,
  printCommandHelp,
  printTopHelp,
  extractGlobalConfig,
  resolveCommandName,
  type ParsedArgs,
} from "./cli.ts";

function loadServers(configPath?: string): ServerMap {
  return loadConfig(configPath ? { configPath } : {});
}

function flagOn(p: ParsedArgs, name: string): boolean {
  return p.flags.get(name) === true || (typeof p.flags.get(name) === "string" && p.flags.get(name) !== undefined && name !== "--http" ? true : p.flags.get(name) === true);
}

function strFlag(p: ParsedArgs, name: string): string | undefined {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

async function cmdMcp(p: ParsedArgs): Promise<void> {
  const hasExplicitConfig = p.flags.has("--config");
  const standalone = p.flags.get("--standalone") === true || hasExplicitConfig;
  const configPath = strFlag(p, "--config");
  const httpRaw = p.flags.get("--http");
  const httpPort = httpRaw === undefined ? undefined : httpRaw === true ? 3779 : Number(httpRaw) || 3779;
  const servers = loadServers(configPath);
  if (!standalone) {
    await ensureDaemon(servers, httpPort ? { httpPort } : {});
    await proxyStdioToDaemon(httpPort);
    return;
  }
  const artifacts = new ArtifactStore();
  const pool = new McpPool(servers, { artifacts });
  const sandbox = new WorkerPoolSandbox({ pool });
  await sandbox.ready();
  const handler = new UpstreamHandler({ pool, sandbox, artifacts, version: VERSION });
  if (httpPort !== undefined) {
    const app = createHttpApp(handler);
    Bun.serve({ port: httpPort, hostname: "127.0.0.1", fetch: app.fetch });
    console.error(`codemode mcp http on 127.0.0.1:${httpPort}/mcp`);
  }
  await serveStdio(handler);
  await sandbox.close();
  await pool.closeAll();
}

async function proxyStdioToDaemon(httpPort?: number): Promise<void> {
  const sock = sockPath();
  const sessionId = crypto.randomUUID();
  const cwd = process.cwd();
  const dec = new TextDecoder();
  let buf = "";
  const write = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
  const reader = Bun.stdin.stream().getReader();
  const lines: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value as Uint8Array, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) lines.push(line);
    }
    while (lines.length > 0) {
      const line = lines.shift()!;
      let req: { id?: string | number | null; method?: string };
      try {
        req = JSON.parse(line) as { id?: string | number | null; method?: string };
      } catch {
        continue;
      }
      void (async () => {
        const sendRpc = () =>
          fetch("http://localhost/rpc", {
            unix: sock,
            method: "POST",
            headers: { "content-type": "application/json", "x-codemode-session": sessionId, "x-codemode-cwd": cwd },
            body: line,
          } as unknown as RequestInit);
        try {
          let res: Response;
          try {
            res = await sendRpc();
          } catch {
            // Daemon may have idle-reaped after 5m; respawn and retry once.
            await ensureDaemon(loadServers(), httpPort ? { httpPort } : {});
            res = await sendRpc();
          }
          if (res.status === 202) return;
          const text = await res.text();
          if (!text) return;
          write(JSON.parse(text));
        } catch (e) {
          if (req.method && !req.method.startsWith("notifications/")) {
            write({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32603, message: `daemon unreachable: ${e instanceof Error ? e.message : String(e)}` } });
          }
        }
      })();
    }
  }
}

async function cmdServe(p: ParsedArgs): Promise<void> {
  const port = Number(strFlag(p, "--port") ?? "3779");
  const configPath = strFlag(p, "--config");
  const servers = loadServers(configPath);
  const daemon = new Daemon(servers, process.env);
  await daemon.listen({ httpPort: port });
  console.error(`codemode serve on 127.0.0.1:${port} (sock ${sockPath()})`);
  const stop = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  await new Promise(() => {});
}

async function cmdImport(p: ParsedArgs): Promise<void> {
  const from = (strFlag(p, "--from") ?? "auto") as Harness | "auto";
  if (!["opencode", "claude", "codex", "antigravity", "fx", "auto"].includes(from)) {
    console.error(`Unknown harness "${from}". Run 'codemode import --help' for usage.`);
    process.exit(1);
  }
  const write = p.flags.get("--write") === true;
  const global = p.flags.get("--global") === true;
  const servers = from === "opencode" && global
    ? importFromOpencode(undefined, { global: true })
    : importFromHarness(from);
  const { scrubServerMapForWrite } = await import("./config.ts");
  const { scrubbed: scrubbedMap, scrubbedFields } = scrubServerMapForWrite(servers);
  const redacted: ServerMap = {};
  for (const [k, v] of Object.entries(scrubbedMap)) {
    if (v.kind === "http") {
      redacted[k] = { ...v, headers: redactHeaders(v.headers ?? {}) };
    } else {
      redacted[k] = v;
    }
  }
  console.log(JSON.stringify({ mcpServers: redacted }, null, 2));
  if (write) {
    const dest = join(homedir(), ".config", "orkestrate", "codemode.json");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(homedir(), ".config", "orkestrate"), { recursive: true });
    writeFileSync(dest, JSON.stringify({ mcpServers: scrubbedMap }, null, 2), "utf8");
    console.error(`wrote ${dest} (placeholders preserved on disk)`);
    if (scrubbedFields.length > 0) {
      console.error(`note: literal credential headers were replaced with placeholders (set these env vars): ${scrubbedFields.join(", ")}`);
    }
  }
}

async function cmdSetup(p: ParsedArgs): Promise<void> {
  const harness = p.positionals[0] as Harness | undefined;
  if (!harness || !["opencode", "claude", "codex", "antigravity", "fx"].includes(harness)) {
    console.error(`harness must be one of: opencode claude codex antigravity fx. Run 'codemode setup --help' for usage.`);
    process.exit(1);
  }
  const httpRaw = p.flags.get("--http");
  const httpUrl = httpRaw === undefined ? undefined : httpRaw === true ? "http://127.0.0.1:3779/mcp" : String(httpRaw);
  console.log(printHarnessConfig(harness, httpUrl ? { httpUrl } : {}));
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

type ServerStatus = "ready" | "unprobed" | "auth needed" | "error";

function isAuthNeededError(kind: string, error: string, hasToken: boolean): boolean {
  if (kind !== "http") return false;
  if (hasToken) return false;
  return /401|auth required|oauth|unauthorized|www-authenticate|invalid_token/i.test(error);
}

function colorStatus(s: ServerStatus): string {
  if (s === "ready") return green(s);
  if (s === "error") return red(s);
  return yellow(s);
}

function oneLine(s: string, max = 120): string {
  return s.replace(/\s+/g, " ").trim().slice(0, max);
}

async function cmdList(p: ParsedArgs): Promise<void> {
  const configPath = strFlag(p, "--config");
  const asJson = p.flags.get("--json") === true;
  const probe = p.flags.get("--probe") === true;
  if (p.positionals.length > 1) {
    console.error(`Too many arguments. Run 'codemode list --help' for usage.`);
    process.exit(1);
  }
  const servers = loadServers(configPath);
  const names = Object.keys(servers).sort();
  const pool = new McpPool(servers, {});
  try {
    const single = p.positionals[0];
    if (single) {
      const cfg = servers[single];
      if (!cfg) {
        const { suggestMatches } = await import("./catalog.ts");
        const sug = suggestMatches(single, names);
        console.error(`Unknown server "${single}"${sug.length ? ` (did you mean: ${sug.join(", ")})?` : ""}`);
        process.exit(1);
      }
      const lists = await pool.listTools(single, { probe: probe ? true : undefined });
      const errors = pool.getServerErrors();
      const err = errors[single];
      const tools = lists[single] ?? [];
      if (asJson) {
        const { getDefaultCache } = await import("./cache.ts");
        const out = tools.map((t) => {
          const observed = getDefaultCache().getObserved(single, t.name);
          const sig = toolSignature(single, {
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            outputSchema: (t as { outputSchema?: unknown }).outputSchema,
            observedOutput: observed,
            readOnlyHint: t.annotations?.readOnlyHint,
          });
          return {
            server: single,
            name: t.name,
            description: t.description ?? "",
            inputSchema: t.inputSchema ?? { type: "object" },
            outputSchema: (t as { outputSchema?: unknown }).outputSchema ?? undefined,
            readOnly: t.annotations?.readOnlyHint === true,
            signature: sig,
          };
        });
        if (err) {
          console.log(JSON.stringify({ server: single, error: oneLine(err, 300), tools: out }, null, 2));
        } else {
          console.log(JSON.stringify(out, null, 2));
        }
        return;
      }
      if (err) {
        const authHint = cfg.kind === "http" && /401|auth required|oauth|unauthorized/i.test(err)
          ? ` — run 'codemode login ${single}'`
          : "";
        console.error(`${red("FAIL")} ${single}: ${oneLine(err, 200)}${authHint}`);
        process.exit(1);
      }
      const { getDefaultCache } = await import("./cache.ts");
      console.log(`${bold(single)} ${dim(`· ${tools.length} tool${tools.length === 1 ? "" : "s"}`)}`);
      for (const t of tools) {
        const observed = getDefaultCache().getObserved(single, t.name);
        const sig = toolSignature(single, {
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          outputSchema: (t as { outputSchema?: unknown }).outputSchema,
          observedOutput: observed,
          readOnlyHint: t.annotations?.readOnlyHint,
        });
        console.log(`  ${cyan(sig)}`);
        const d = oneLine(t.description ?? "", 120);
        if (d) console.log(`    ${dim(d)}`);
      }
      return;
    }

    // Table mode.
    const lists = await pool.listTools(undefined, { probe });
    const errors = pool.getServerErrors();
    const { getStoredToken } = await import("./oauth.ts");
    const rows: { name: string; transport: string; status: ServerStatus; toolCount: number; error?: string }[] = [];
    for (const name of names) {
      const cfg = servers[name]!;
      const transport = cfg.kind;
      const err = errors[name];
      let hasToken = false;
      if (cfg.kind === "http") {
        try {
          hasToken = getStoredToken(cfg.url) !== null;
        } catch {
          hasToken = false;
        }
      }
      let status: ServerStatus;
      if (err) {
        status = isAuthNeededError(cfg.kind, err, hasToken) ? "auth needed" : "error";
      } else {
        status = pool.isProbed(name) ? "ready" : "unprobed";
      }
      rows.push({ name, transport, status, toolCount: (lists[name] ?? []).length, error: err });
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          rows.map((r) => ({
            name: r.name,
            transport: r.transport,
            status: r.status,
            toolCount: r.toolCount,
            ...(r.status === "ready" ? { tools: (lists[r.name] ?? []).map((t) => t.name) } : {}),
            ...(r.error ? { error: oneLine(r.error, 300) } : {}),
          })),
          null,
          2,
        ),
      );
      return;
    }

    if (rows.length === 0) {
      console.log(dim("No MCP servers configured."));
      console.log(dim("Add one: codemode add gh https://mcp.example.com/mcp"));
      return;
    }
    console.log(
      renderTable(
        [bold("SERVER"), bold("TRANSPORT"), bold("STATUS"), bold("TOOLS")],
        rows.map((r) => [r.name, r.transport, colorStatus(r.status), String(r.toolCount)]),
      ),
    );
    const ready = rows.filter((r) => r.status === "ready").length;
    const unprobed = rows.filter((r) => r.status === "unprobed").length;
    const authNeeded = rows.filter((r) => r.status === "auth needed").length;
    const failed = rows.filter((r) => r.status === "error").length;
    const totalTools = rows.reduce((n, r) => n + r.toolCount, 0);
    let footer = `${names.length} server${names.length === 1 ? "" : "s"} (${ready} ready · ${totalTools} tools · ${unprobed} unprobed`;
    if (authNeeded > 0) footer += ` · ${authNeeded} auth needed`;
    if (failed > 0) footer += ` · ${failed} error`;
    footer += ")";
    console.log(dim(footer));
    console.log(dim("Inspect one server: codemode list <server>"));
    if (!configPath && hasUntrustedLocalConfig(process.cwd())) {
      console.error(`Untrusted ./.codemode.json skipped — run 'codemode trust' to enable.`);
    }
  } finally {
    await pool.closeAll();
    try {
      if (!configPath && hasUntrustedLocalConfig(process.cwd())) {
        // Already warned in table mode; warn once for single/JSON modes.
        // Table mode warned above — this covers early-return paths without duplicating
        // when rows.length > 0 table already printed (dedupe via flag is overkill;
        // a second identical line is acceptable but we avoid it by checking single mode).
      }
    } catch { /* ignore */ }
  }
}

async function cmdSkill(p: ParsedArgs): Promise<void> {
  void p;
  const candidates = [
    fileURLToPath(new URL("../skills/codemode/SKILL.md", import.meta.url)),
    join(process.cwd(), "skills/codemode/SKILL.md"),
  ];
  for (const c of candidates) {
    try {
      if (existsSync(c)) {
        console.log(readFileSync(c, "utf8").trimEnd());
        return;
      }
    } catch { /* try next */ }
  }
  console.error("SKILL.md not found");
  process.exit(1);
}

async function cmdExec(p: ParsedArgs): Promise<void> {
  const hasExplicitConfig = p.flags.has("--config");
  const standalone = p.flags.get("--standalone") === true || hasExplicitConfig;
  const configPath = strFlag(p, "--config");
  const timeoutRaw = strFlag(p, "--timeout");
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
  const checkpoint = strFlag(p, "--checkpoint");
  const codeArg = p.positionals[0];
  let code: string;
  if (!codeArg || codeArg === "-") {
    code = await Bun.stdin.text();
  } else {
    code = codeArg;
  }
  if (!code.trim()) {
    console.error("exec: empty code");
    process.exit(1);
  }
  const servers = loadServers(configPath);
  if (!standalone) {
    await ensureDaemon(servers);
    const res = await fetch("http://localhost/", {
      unix: sockPath(),
      method: "POST",
      headers: { "content-type": "application/json", "x-codemode-cwd": process.cwd(), "x-codemode-session": crypto.randomUUID() },
      body: JSON.stringify({ op: "execute", code, timeoutMs, checkpoint }),
    } as unknown as RequestInit).then((r) => r.json()).catch(() => null) as { ok: boolean; value?: unknown; error?: string; checkpoint?: string; logs?: string[] } | null;
    if (!res) {
      console.error("daemon exec failed; retry with --standalone");
      process.exit(1);
    }
    if (Array.isArray(res.logs) && res.logs.length > 0) console.error(res.logs.join("\n"));
    if (!res.ok) {
      console.error(`exec failed: ${res.error}`);
      if (res.checkpoint) console.error(`checkpoint: ${res.checkpoint}`);
      process.exit(1);
    }
    console.log(typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2));
    if (res.checkpoint) console.error(`checkpoint: ${res.checkpoint}`);
    return;
  }
  const pool = new McpPool(servers, {});
  const sandbox = new WorkerPoolSandbox({ pool });
  try {
    await sandbox.ready();
    const res = await sandbox.execute({ code, timeoutMs, checkpoint });
    if (res.logs.length) console.error(res.logs.join("\n"));
    console.log(typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2));
    console.error(`checkpoint: ${res.checkpoint}`);
  } finally {
    await sandbox.close();
    await pool.closeAll();
  }
}

async function cmdAdd(p: ParsedArgs, rawBefore: string[]): Promise<void> {
  const { addServerToConfig, globalConfigPath, localConfigPath } = await import("./config.ts");
  const local = p.flags.get("--local") === true;
  // Collect repeatable --header / --env: prefer parsed multiFlags (all preserved),
  // fall back to raw args scan for compatibility.
  const envs: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const multiEnv = p.multiFlags?.get("--env") ?? [];
  const multiHeader = p.multiFlags?.get("--header") ?? [];
  if (multiEnv.length > 0 || multiHeader.length > 0) {
    for (const kv of multiEnv) {
      const eq = kv.indexOf("=");
      if (eq > 0) envs[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    for (const kv of multiHeader) {
      const colon = kv.indexOf(":");
      if (colon > 0) headers[kv.slice(0, colon).trim()] = kv.slice(colon + 1).trim();
    }
  } else {
    for (let i = 0; i < rawBefore.length; i++) {
      const t = rawBefore[i]!;
      if (t === "--env" && rawBefore[i + 1] !== undefined) {
        const kv = rawBefore[i + 1]!;
        const eq = kv.indexOf("=");
        if (eq > 0) envs[kv.slice(0, eq)] = kv.slice(eq + 1);
      } else if (t.startsWith("--env=")) {
        const kv = t.slice("--env=".length);
        const eq = kv.indexOf("=");
        if (eq > 0) envs[kv.slice(0, eq)] = kv.slice(eq + 1);
      } else if (t === "--header" && rawBefore[i + 1] !== undefined) {
        const kv = rawBefore[i + 1]!;
        const colon = kv.indexOf(":");
        if (colon > 0) headers[kv.slice(0, colon).trim()] = kv.slice(colon + 1).trim();
      } else if (t.startsWith("--header=")) {
        const kv = t.slice("--header=".length);
        const colon = kv.indexOf(":");
        if (colon > 0) headers[kv.slice(0, colon).trim()] = kv.slice(colon + 1).trim();
      }
    }
  }
  const name = p.positionals[0];
  if (!name) {
    console.error(`Missing <name>. Run 'codemode add --help' for usage.`);
    process.exit(1);
  }
  let cfg: import("./config.ts").ServerConfig;
  if (p.afterDashDash.length > 0) {
    const cmdParts = p.afterDashDash;
    if (cmdParts.length === 0) {
      console.error("add: missing command after --");
      process.exit(1);
    }
    cfg = { kind: "stdio", command: cmdParts[0]!, args: cmdParts.slice(1), env: envs };
  } else {
    const url = p.positionals[1];
    if (!url) {
      console.error(`Missing <url>. Run 'codemode add --help' for usage.`);
      process.exit(1);
    }
    cfg = { kind: "http", url, headers };
  }
  const dest = local ? localConfigPath(process.cwd()) : (process.env["ORKESTRATE_CODEMODE_CONFIG"] ?? globalConfigPath());
  addServerToConfig(name, cfg, dest);
  if (local) {
    try {
      trustProject(process.cwd());
    } catch { /* ignore */ }
  }
  console.log(`added ${name} -> ${dest} (hot-reloads automatically, no sync needed)`);
  if (await daemonReachable()) {
    await fetch("http://localhost/refresh", { unix: sockPath(), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ server: name }) } as unknown as RequestInit).catch(() => null);
  }
}

async function cmdTrust(p: ParsedArgs): Promise<void> {
  const { resolve } = await import("node:path");
  const dir = p.positionals[0] ? resolve(p.positionals[0]) : process.cwd();
  trustProject(dir);
  console.log(`trusted ${dir}`);
}

async function cmdUntrust(p: ParsedArgs): Promise<void> {
  const { resolve } = await import("node:path");
  const dir = p.positionals[0] ? resolve(p.positionals[0]) : process.cwd();
  const had = untrustProject(dir);
  console.log(had ? `untrusted ${dir}` : `${dir} was not trusted`);
}

async function cmdRm(p: ParsedArgs): Promise<void> {
  const { removeServerFromConfig, globalConfigPath, localConfigPath } = await import("./config.ts");
  const local = p.flags.get("--local") === true;
  const name = p.positionals[0];
  if (!name) {
    console.error(`Missing <name>. Run 'codemode rm --help' for usage.`);
    process.exit(1);
  }
  const dest = local ? localConfigPath(process.cwd()) : (process.env["ORKESTRATE_CODEMODE_CONFIG"] ?? globalConfigPath());
  removeServerFromConfig(name, dest);
  console.log(`removed ${name} from ${dest}`);
  if (await daemonReachable()) {
    await fetch("http://localhost/refresh", { unix: sockPath(), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ server: name }) } as unknown as RequestInit).catch(() => null);
  }
}

async function cmdRefresh(p: ParsedArgs): Promise<void> {
  if (p.positionals.length > 1) {
    console.error(`Too many arguments. Run 'codemode refresh --help' for usage.`);
    process.exit(1);
  }
  const server = p.positionals[0];
  const configPath = strFlag(p, "--config");
  if (await daemonReachable()) {
    const q = server ? `?server=${encodeURIComponent(server)}` : "";
    const res = await fetch(`http://localhost/refresh${q}`, { unix: sockPath(), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(server ? { server } : {}) } as unknown as RequestInit).catch(() => null);
    console.log(res?.ok ? `refreshed ${server ?? "all servers"}` : `refresh failed`);
    return;
  }
  const servers = loadServers(configPath);
  const pool = new McpPool(servers, {});
  try {
    const lists = await pool.refresh(server);
    console.log(`refreshed ${Object.keys(lists).join(", ") || server}`);
  } finally {
    await pool.closeAll();
  }
}

async function cmdSyncAlias(p: ParsedArgs): Promise<void> {
  await cmdRefresh(p);
}

async function cmdRestart(p: ParsedArgs): Promise<void> {
  void p;
  if (await daemonReachable()) {
    await fetch("http://localhost/shutdown", { unix: sockPath(), method: "POST" } as unknown as RequestInit).catch(() => null);
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (!(await daemonReachable())) break;
    }
  }
  const servers = loadServers();
  await ensureDaemon(servers);
  console.log(await daemonReachable() ? "daemon restarted" : "daemon restart failed");
}

// ---------------------------------------------------------------------------
// auth (shared handlers for `auth login|logout|status` + top-level aliases)
// ---------------------------------------------------------------------------

async function handleLogin(server: string | undefined, p: ParsedArgs): Promise<void> {
  const { loginServer } = await import("./oauth.ts");
  const noOpen = p.flags.get("--no-open") === true;
  const scopeRaw = strFlag(p, "--scope");
  if (!server) {
    console.error(`Missing <server>. Run 'codemode login --help' for usage.`);
    process.exit(1);
  }
  const configPath = strFlag(p, "--config");
  const servers = loadServers(configPath);
  const cfg = servers[server];
  if (!cfg) {
    const { suggestMatches } = await import("./catalog.ts");
    const sug = suggestMatches(server, Object.keys(servers));
    console.error(`Unknown server "${server}"${sug.length ? ` (did you mean: ${sug.join(", ")})?` : ""}`);
    process.exit(1);
  }
  if (cfg.kind !== "http") {
    console.error(`login only applies to http servers (got ${cfg.kind})`);
    process.exit(1);
  }
  const scopes = scopeRaw ? scopeRaw.split(/[ ,]+/).filter(Boolean) : (cfg.oauth && cfg.oauth !== false && cfg.oauth.scopes ? cfg.oauth.scopes : undefined);
  const preconfigured = cfg.oauth && cfg.oauth !== false ? { clientId: cfg.oauth.clientId, clientSecret: cfg.oauth.clientSecret } : undefined;
  const tok = await loginServer(cfg.url, { scope: scopes, noOpen, preconfigured });
  console.log(`logged in ${server} (scopes: ${tok.scope ?? scopes?.join(" ") ?? "(none)"}, expires: ${tok.expiresAt ? new Date(tok.expiresAt).toISOString() : "unknown"})`);
}

async function handleLogout(server: string | undefined): Promise<void> {
  const { clearToken } = await import("./oauth.ts");
  if (!server) {
    console.error(`Missing <server>. Run 'codemode logout --help' for usage.`);
    process.exit(1);
  }
  const servers = loadServers();
  const cfg = servers[server];
  if (!cfg || cfg.kind !== "http") {
    console.error(`Unknown http server "${server}"`);
    process.exit(1);
  }
  const had = clearToken(cfg.url);
  console.log(had ? `logged out ${server}` : `${server}: no stored token`);
}

async function handleAuthStatus(): Promise<void> {
  const { listStoredAuth } = await import("./oauth.ts");
  const rows = listStoredAuth();
  if (rows.length === 0) {
    console.log("no stored OAuth tokens");
    return;
  }
  console.log(renderTable(
    [bold("RESOURCE"), bold("SCOPES"), bold("EXPIRES"), bold("VIA")],
    rows.map((r) => [
      r.resource,
      r.scopes ?? "(none)",
      `${r.expiresAt ? new Date(r.expiresAt).toISOString() : "unknown"}${r.expired ? " (expired)" : ""}`,
      r.registrationMethod ?? "?",
    ]),
  ));
}

async function cmdAuth(rawArgs: string[]): Promise<void> {
  const dashIdx = rawArgs.indexOf("--");
  const before = dashIdx >= 0 ? rawArgs.slice(0, dashIdx) : rawArgs;
  // Nested help takes precedence: `auth login -h` must show login help, not auth help.
  if (before.includes("-h") || before.includes("--help")) {
    const firstNonFlag = before.find((t) => !t.startsWith("-"));
    if (firstNonFlag === "login") {
      printCommandHelp(["auth", "login"]);
      process.exit(0);
    }
    if (firstNonFlag === "logout") {
      printCommandHelp(["auth", "logout"]);
      process.exit(0);
    }
    if (firstNonFlag === "status") {
      printCommandHelp(["auth", "status"]);
      process.exit(0);
    }
    printCommandHelp(["auth"]);
    process.exit(0);
  }
  const sub = rawArgs[0];
  if (!sub) {
    printCommandHelp(["auth"]);
    process.exit(1);
  }
  if (sub.startsWith("-")) {
    console.error(`Unknown option "${sub}". Run 'codemode auth --help' for usage.`);
    process.exit(1);
  }
  if (sub === "login") {
    const subParsed = parseStrict(["auth", "login"], rawArgs.slice(1));
    if (subParsed.positionals.length > 1) {
      console.error(`Too many arguments. Run 'codemode auth login --help' for usage.`);
      process.exit(1);
    }
    await handleLogin(subParsed.positionals[0], subParsed);
    return;
  }
  if (sub === "logout") {
    const subParsed = parseStrict(["auth", "logout"], rawArgs.slice(1));
    if (subParsed.positionals.length > 1) {
      console.error(`Too many arguments. Run 'codemode auth logout --help' for usage.`);
      process.exit(1);
    }
    await handleLogout(subParsed.positionals[0]);
    return;
  }
  if (sub === "status") {
    const subParsed = parseStrict(["auth", "status"], rawArgs.slice(1));
    if (subParsed.positionals.length > 0) {
      console.error(`Too many arguments. Run 'codemode auth status --help' for usage.`);
      process.exit(1);
    }
    await handleAuthStatus();
    return;
  }
  console.error(`Unknown auth subcommand "${sub}". Run 'codemode auth --help' for usage.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

async function cmdDoctor(p: ParsedArgs): Promise<void> {
  const configPath = strFlag(p, "--config");
  const showTokens = p.flags.get("--tokens") === true;
  const servers = loadServers(configPath);
  const { globalConfigPath, localConfigPath } = await import("./config.ts");
  const cfgLabel = `${globalConfigPath()} · ${localConfigPath(process.cwd())}`;

  const rows: [string, string, string][] = [];
  const bunVer = Bun.version;
  const [maj = "0", min = "0"] = bunVer.split(".");
  const bunOk = Number(maj) > 1 || (Number(maj) === 1 && Number(min) >= 4);
  rows.push(["bun >= 1.4", bunOk ? colorStatus("ready").replace("ready", "ok") : red("FAIL"), bunVer]);

  rows.push(["config", green("ok"), `${cfgLabel} (${Object.keys(servers).length} servers)`]);

  const running = await daemonReachable();
  rows.push(["daemon", running ? green("running") : dim("stopped"), `sock ${sockPath()}`]);

  const pool = new McpPool(servers, {});
  try {
    const lists = await pool.listTools(undefined, { probe: true });
    const errors = pool.getServerErrors();
    const { getStoredToken } = await import("./oauth.ts");
    for (const name of Object.keys(servers).sort()) {
      const cfg = servers[name]!;
      const err = errors[name];
      if (err) {
        let hasToken = false;
        if (cfg.kind === "http") {
          try {
            hasToken = getStoredToken(cfg.url) !== null;
          } catch {
            hasToken = false;
          }
        }
        if (isAuthNeededError(cfg.kind, err, hasToken)) {
          rows.push([`server ${name}`, yellow("auth needed"), `run 'codemode login ${name}'`]);
        } else {
          rows.push([`server ${name}`, red("FAIL"), oneLine(err, 160)]);
        }
      } else {
        const n = (lists[name] ?? []).length;
        rows.push([`server ${name}`, green("ok"), `${n} tool${n === 1 ? "" : "s"}`]);
      }
    }

    // Tenon parts: slot providers + layer diagnostics (report-only).
    let cliRt: CliRuntime | null = null;
    try {
      cliRt = await bootCliRuntime(configPath);
      for (const r of cliRt.rt.inspectAll()) {
        const def = cliRt.rt.parts.get(r.partId)?.def;
        rows.push([
          `part ${r.partId}`,
          r.state === "ACTIVE" ? green("ok") : dim(r.state.toLowerCase()),
          `${r.version} · ${partSourceLabel(def?.sourceFile)}`.slice(0, 200),
        ]);
      }
      for (const d of cliRt.rt.diagnostics) {
        rows.push([`layer ${d.partId ?? d.slotId ?? "?"}`, yellow("warn"), `[${d.code}] ${oneLine(d.message, 140)}`]);
      }
      if (cliRt.rt.diagnostics.some((d) => d.code === "E_UNTRUSTED_REPO_PART")) {
        rows.push(["repo parts", yellow("untrusted"), "run 'codemode trust' to enable"]);
      }
    } catch { /* parts must never break doctor */ }
    finally {
      await cliRt?.close().catch(() => {});
    }
    const failed = rows.some(([, s]) => stripForCheck(s) === "FAIL") || !bunOk;
    console.log(renderTable([bold("CHECK"), bold("STATUS"), bold("DETAIL")], rows.map(([a, b, c]) => [a, b, c])));
    if (!configPath && hasUntrustedLocalConfig(process.cwd())) {
      console.error(`Untrusted ./.codemode.json skipped — run 'codemode trust' to enable.`);
    }
    if (showTokens) {
      const rawText = JSON.stringify(lists);
      const catalog: Record<string, { tools: { name: string; description?: string; inputSchema?: unknown }[] }> = {};
      for (const [srv, tools] of Object.entries(lists)) {
        catalog[srv] = { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) };
      }
      const desc = buildExecuteDescription(catalog as never);
      const cmp = compareTokens(rawText, desc);
      const pct = cmp.raw > 0 ? ((cmp.saved / cmp.raw) * 100).toFixed(1) : "0.0";
      console.log(`tokens: raw tools/list ~${cmp.raw} vs codemode execute ~${cmp.codemode} (saved ~${cmp.saved}, ${pct}% saved)`);
    }
    if (failed) process.exit(1);
  } catch (e) {
    console.log(renderTable([bold("CHECK"), bold("STATUS"), bold("DETAIL")], rows.map(([a, b, c]) => [a, b, c])));
    console.error(red(`FAIL connect — ${e instanceof Error ? e.message : String(e)}`.slice(0, 200)));
    process.exit(1);
  } finally {
    await pool.closeAll();
  }
}

// ---------------------------------------------------------------------------
// Tenon mechanics: inspect / eject / swap / share / verify / plugin / doctor
// ---------------------------------------------------------------------------

type CliRuntime = {
  rt: import("./tenon.ts").TenonRuntime;
  pool: McpPool;
  sandbox: WorkerPoolSandbox;
  close: () => Promise<void>;
};

/** Boot a throwaway Tenon runtime for mechanic commands (closed afterwards). */
async function bootCliRuntime(configPath?: string): Promise<CliRuntime> {
  const { createCodemodeRuntime } = await import("./tenon.ts");
  const servers = loadServers(configPath);
  const pool = new McpPool(servers, {});
  const sandbox = new WorkerPoolSandbox({ pool });
  const rt = await createCodemodeRuntime({ pool, sandbox });
  return {
    rt,
    pool,
    sandbox,
    close: async () => {
      await sandbox.close().catch(() => {});
      await pool.closeAll().catch(() => {});
    },
  };
}

/** Short source label for inspect/doctor rows. */
function partSourceLabel(sourceFile: string | undefined): string {
  if (!sourceFile) return "builtin";
  if (sourceFile.includes("src/parts/") || sourceFile.endsWith("src/tenon.ts")) return "builtin";
  if (sourceFile.includes(".codemode")) return "repo-override";
  const home = process.env.HOME ?? "";
  if (home && sourceFile.startsWith(home)) return "user-override";
  return "file";
}

/** Resolve a slot-or-part id to its live runtime entry. */
function resolvePartEntry(
  rt: TenonRuntime,
  target: string,
): { def: PartDef; api: unknown } {
  const byId = rt.parts.get(target);
  if (byId) return { def: byId.def, api: byId.next?.api ?? byId.api };
  const pid = rt.slotProvider.get(target);
  if (pid) {
    const e = rt.parts.get(pid);
    if (e) return { def: e.def, api: e.next?.api ?? e.api };
  }
  // Suffix match: `search` matches `codemode.search` / `search.default`.
  for (const e of rt.parts.values()) {
    if (e.def.slot === target || e.def.slot.endsWith(`.${target}`) || e.def.id === target || e.def.id.endsWith(`.${target}`)) {
      return { def: e.def, api: e.next?.api ?? e.api };
    }
  }
  throw new Error(`unknown slot or part "${target}" (see 'codemode inspect')`);
}

/** Strip the `error: ` prefix from runMechanic failure output for CLI messages. */
function mechanicErr(output: string): string {
  return output.replace(/^error:\s*/, "");
}

/** Extract a human error from runMechanic swap failure output (JSON or prefixed). */
function swapErrText(output: string): string {
  try {
    const j = JSON.parse(output) as { error?: unknown };
    if (j && typeof j.error === "string" && j.error) return j.error;
  } catch { /* not JSON: fall through */ }
  return mechanicErr(output);
}

/** Shared mechanic wiring: user parts dir + plugin lockfile + project trust. */
async function mechanicBaseOpts(): Promise<{
  cwd: string;
  partsDir: string;
  lockPath: string;
  isMcp: boolean;
  skipConfirm: boolean;
  isTrusted: (cwd: string) => boolean;
  resolveTarget: typeof resolvePartEntry;
}> {
  const { userPartsDir } = await import("./tenon.ts");
  const { pluginsLockPath } = await import("./kernel/paths.ts");
  const { isProjectTrusted } = await import("./config.ts");
  return {
    cwd: process.cwd(),
    partsDir: userPartsDir(),
    lockPath: pluginsLockPath(),
    isMcp: false,
    skipConfirm: true,
    isTrusted: isProjectTrusted,
    resolveTarget: resolvePartEntry,
  };
}

async function cmdInspect(p: ParsedArgs): Promise<void> {
  const { runMechanic } = await import("@orkestrate/tenon");
  const cli = await bootCliRuntime(strFlag(p, "--config"));
  try {
    const res = await runMechanic(cli.rt, "codemode", "inspect", [], await mechanicBaseOpts());
    if (res.code !== 0) {
      console.error(mechanicErr(res.output));
      process.exit(1);
    }
    const inspected = (res.data as Array<{ partId: string; slot: string; version: string; state: string }>) ?? [];
    const rows = inspected.map((r) => {
      const def = cli.rt.parts.get(r.partId)?.def;
      const diag = cli.rt.diagnostics.find((d) => d.partId === r.partId || d.partId === def?.slot);
      return {
        slot: r.slot,
        id: r.partId,
        version: r.version,
        source: partSourceLabel(def?.sourceFile),
        health: diag ? "error" : r.state === "ACTIVE" ? "ok" : r.state.toLowerCase(),
        detail: diag?.message ?? "",
      };
    });
    if (p.flags.get("--json") === true) {
      console.log(JSON.stringify({ slots: rows, diagnostics: cli.rt.diagnostics }, null, 2));
      return;
    }
    console.log(
      renderTable(
        [bold("SLOT"), bold("PART"), bold("VERSION"), bold("SOURCE"), bold("HEALTH")],
        rows.map((r) => [
          r.slot,
          r.id,
          r.version,
          r.source,
          r.health === "ok" ? green("ok") : r.health === "disabled" ? dim("disabled") : red("error"),
        ]),
      ),
    );
    for (const r of rows.filter((x) => x.detail)) console.error(`${yellow("!")} ${r.id}: ${oneLine(r.detail, 200)}`);
    if (rows.length === 0) console.log(dim("No parts registered."));
  } finally {
    await cli.close();
  }
}

async function cmdEject(p: ParsedArgs): Promise<void> {
  const { userPartsDir } = await import("./tenon.ts");
  const { runMechanic } = await import("@orkestrate/tenon");
  const id = p.positionals[0];
  if (!id) {
    console.error(`Missing <id>. Run 'codemode eject --help' for usage.`);
    process.exit(1);
  }
  if (p.positionals.length > 1) {
    console.error(`Too many arguments. Run 'codemode eject --help' for usage.`);
    process.exit(1);
  }
  const cli = await bootCliRuntime(strFlag(p, "--config"));
  try {
    const { existsSync: exists } = await import("node:fs");
    const { join } = await import("node:path");
    let dest = strFlag(p, "--out");
    if (!dest) {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(userPartsDir(), { recursive: true });
      try {
        dest = join(userPartsDir(), `${resolvePartEntry(cli.rt, id).def.id}.ts`);
      } catch (e) {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
      }
    }
    if (exists(dest) && p.flags.get("--force") !== true) {
      console.error(`refusing to overwrite ${dest} (pass --force)`);
      process.exit(1);
    }
    // Delegate the eject (copy + tenon-import pinning) to @orkestrate/tenon.
    const argv = [id, "--out", dest];
    if (p.flags.get("--force") === true) argv.push("--force");
    const res = await runMechanic(cli.rt, "codemode", "eject", argv, await mechanicBaseOpts());
    if (res.code !== 0) {
      console.error(mechanicErr(res.output));
      process.exit(1);
    }
    console.log(`ejected ${id} -> ${res.output || dest} (live on next start; 'codemode swap' for immediate)`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  } finally {
    await cli.close();
  }
}

async function cmdSwap(p: ParsedArgs): Promise<void> {
  const { loadPartFile, requireMechanic } = await import("./tenon.ts");
  const { daemonSwap } = await import("./daemon.ts");
  const { runMechanic } = await import("@orkestrate/tenon");
  const target = p.positionals[0];
  const withFile = strFlag(p, "--with");
  if (!target || p.positionals.length > 1) {
    console.error(`Usage: codemode swap <slot|id> --with <file> [--yes] [--no-persist]. Run 'codemode swap --help' for usage.`);
    process.exit(1);
  }
  if (!withFile) {
    console.error(`Missing --with <file>. Run 'codemode swap --help' for usage.`);
    process.exit(1);
  }
  try {
    requireMechanic({ confirmed: p.flags.get("--yes") === true, isMcp: false });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  const { resolve } = await import("node:path");
  const file = resolve(withFile);
  // Trust-gated repo parts: refuse cleanly when the file lives in an
  // untrusted <cwd>/.codemode/ tree.
  const { isProjectTrusted } = await import("./config.ts");
  const cwd = process.cwd();
  const repoRoot = resolve(cwd, ".codemode");
  if ((file === repoRoot || file.startsWith(repoRoot + "/")) && !isProjectTrusted(cwd)) {
    console.error(`untrusted repo part ${file} refused — run 'codemode trust' to enable`);
    process.exit(1);
  }
  const cli = await bootCliRuntime(strFlag(p, "--config"));
  try {
    // Pre-flight: load + verify the part before touching anything live.
    let def: PartDef;
    try {
      def = await loadPartFile(file);
    } catch (e) {
      // Broken file (syntax error, missing export, secret literal): the old
      // provider stays live — report and exit without swapping.
      console.error(`swap refused (old provider live): ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    try {
      const expected = resolvePartEntry(cli.rt, target);
      if (def.slot !== expected.def.slot) {
        console.error(`swap refused (old provider live): slot mismatch: part targets ${def.slot} (id ${def.id}), asked for ${target} (${expected.def.slot})`);
        process.exit(1);
      }
    } catch (e) {
      if (target !== def.slot && target !== def.id) {
        console.error(`swap refused (old provider live): ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
    }
    try {
      cli.rt.verifyPart(def);
    } catch (e) {
      console.error(`swap refused (old provider live): ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
    // Delegate persist + live swap + rollback to @orkestrate/tenon.
    // onSwap hot-swaps the live daemon with the PINNED persisted path so
    // external files with bare "@orkestrate/tenon" resolve cleanly.
    const { userPartsDir } = await import("./tenon.ts");
    const { pluginsLockPath } = await import("./kernel/paths.ts");
    const argv = [target, "--with", file];
    if (p.flags.get("--yes") === true) argv.push("--yes");
    if (p.flags.get("--no-persist") === true) argv.push("--no-persist");
    let liveUpdated = false;
    let swappedDef: PartDef | null = null;
    const res = await runMechanic(cli.rt, "codemode", "swap", argv, {
      cwd,
      partsDir: userPartsDir(),
      lockPath: pluginsLockPath(),
      isMcp: false,
      isTrusted: isProjectTrusted,
      resolveTarget: resolvePartEntry,
      onSwap: async (activeFile, activeDef) => {
        swappedDef = activeDef as PartDef;
        const live = await daemonSwap(activeFile, { slot: activeDef.slot, cwd });
        if (live.reachable && live.ok) {
          liveUpdated = true;
          return { ok: true };
        }
        if (live.reachable && !live.ok) return { ok: false, error: live.error ?? "unknown error" };
        return { ok: true };
      },
    });
    if (res.code !== 0) {
      console.error(`swap failed, rolled back (old provider live): ${swapErrText(res.output)}`);
      process.exit(1);
    }
    const done = swappedDef ?? def;
    console.log(`swapped ${done.slot} -> ${done.id} (${done.version})${liveUpdated ? " [live daemon updated]" : " [persisted; active on next daemon start]"}`);
  } finally {
    await cli.close();
  }
}

async function cmdShare(p: ParsedArgs): Promise<void> {
  const { runMechanic } = await import("@orkestrate/tenon");
  const id = p.positionals[0];
  if (!id) {
    console.error(`Missing <id>. Run 'codemode share --help' for usage.`);
    process.exit(1);
  }
  if (p.positionals.length > 1) {
    console.error(`Too many arguments. Run 'codemode share --help' for usage.`);
    process.exit(1);
  }
  const cli = await bootCliRuntime(strFlag(p, "--config"));
  try {
    // Resolve suffixes (`search` -> `codemode.search`) to the canonical id.
    let canonical = id;
    try {
      canonical = resolvePartEntry(cli.rt, id).def.id;
    } catch {
      canonical = id;
    }
    const out = strFlag(p, "--out");
    const force = p.flags.get("--force") === true;
    if (out) {
      const { existsSync: exists } = await import("node:fs");
      if (exists(out) && !force) {
        console.error(`refusing to overwrite ${out} (pass --force)`);
        process.exit(1);
      }
    }
    const argv = [canonical];
    if (out) argv.push("--out", out);
    if (force) argv.push("--force");
    const res = await runMechanic(cli.rt, "codemode", "share", argv, await mechanicBaseOpts());
    if (res.code !== 0) {
      const msg = mechanicErr(res.output);
      if (/(E_EXISTS|exists)/.test(msg) && out) {
        console.error(`refusing to overwrite ${out} (pass --force)`);
      } else {
        console.error(msg);
      }
      process.exit(1);
    }
    const m = res.data as { name: string; version: string; slot: string; slotVersion: string; sourceFile: string; sha256: string };
    console.log(JSON.stringify(out ? { ...m, shared: out } : m, null, 2));
  } finally {
    await cli.close();
  }
}

async function cmdVerify(p: ParsedArgs): Promise<void> {
  const { scanSecretLiterals, runMechanic } = await import("@orkestrate/tenon");
  const id = p.positionals[0];
  if (!id) {
    console.error(`Missing <id>. Run 'codemode verify --help' for usage.`);
    process.exit(1);
  }
  if (p.positionals.length > 1) {
    console.error(`Too many arguments. Run 'codemode verify --help' for usage.`);
    process.exit(1);
  }
  const cli = await bootCliRuntime(strFlag(p, "--config"));
  try {
    // Contract check delegates to @orkestrate/tenon; the secret-literal scan
    // stays codemode-side (runMechanic verify covers contracts only).
    const res = await runMechanic(cli.rt, "codemode", "verify", [id], await mechanicBaseOpts());
    const errors: string[] = [];
    if (res.code !== 0) errors.push(mechanicErr(res.output));
    let defId = id;
    try {
      const entry = resolvePartEntry(cli.rt, id);
      defId = entry.def.id;
      if (errors.length === 0) {
        const { readFileSync, existsSync: exists } = await import("node:fs");
        if (entry.def.sourceFile && exists(entry.def.sourceFile)) {
          const hits = scanSecretLiterals(readFileSync(entry.def.sourceFile, "utf8"));
          if (hits.length > 0) errors.push(`raw secret literal in ${entry.def.sourceFile}`);
        } else if (!entry.def.sourceFile) {
          errors.push(`${entry.def.id}: no sourceFile — refusing empty stub`);
        }
      }
    } catch (e) {
      if (errors.length === 0) errors.push(e instanceof Error ? e.message : String(e));
    }
    if (errors.length === 0) {
      console.log(`verified ${defId} (contract ok, no secret literals)`);
    } else {
      for (const err of errors) console.error(`${red("FAIL")} ${defId}: ${err.slice(0, 300)}`);
      process.exit(1);
    }
  } finally {
    await cli.close();
  }
}

async function cmdPlugin(rawArgs: string[]): Promise<void> {
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    const firstNonFlag = rawArgs.find((t) => !t.startsWith("-"));
    if (firstNonFlag && ["add", "remove", "list", "enable", "disable", "update"].includes(firstNonFlag)) {
      printCommandHelp(["plugin", firstNonFlag]);
      process.exit(0);
    }
    printCommandHelp(["plugin"]);
    process.exit(0);
  }
  const sub = rawArgs[0];
  if (!sub) {
    printCommandHelp(["plugin"]);
    process.exit(1);
  }
  if (sub.startsWith("-")) {
    console.error(`Unknown option "${sub}". Run 'codemode plugin --help' for usage.`);
    process.exit(1);
  }
  if (!["add", "remove", "list", "enable", "disable", "update"].includes(sub)) {
    console.error(`Unknown plugin subcommand "${sub}". Run 'codemode plugin --help' for usage.`);
    process.exit(1);
  }
  const { runMechanic } = await import("@orkestrate/tenon");
  const { userPartsDir } = await import("./tenon.ts");
  // add/remove/list/enable/disable delegate to @orkestrate/tenon's
  // runMechanic (needs a live runtime for verify/remove); update stays
  // manual (local-file refresh, lock-format aware).
  const needsRt = ["add", "remove", "list", "enable", "disable"].includes(sub);
  const cli = needsRt ? await bootCliRuntime() : null;
  const baseOpts = await mechanicBaseOpts();
  try {
  switch (sub) {
    case "add": {
      const p = parseStrict(["plugin", "add"], rawArgs.slice(1));
      const spec = p.positionals[0];
      if (!spec || p.positionals.length > 1) {
        console.error(`Usage: codemode plugin add <spec> [--index <urlOrPath>] [--yes]. Run 'codemode plugin add --help' for usage.`);
        process.exit(1);
      }
      const indexRaw = p.flags.get("--index");
      if (indexRaw !== undefined && typeof indexRaw !== "string") {
        console.error(`Option "--index" requires a value. Run 'codemode plugin add --help' for usage.`);
        process.exit(1);
      }
      const index = typeof indexRaw === "string" ? indexRaw : undefined;
      // Raw unpinned https:// URLs are never fetched — pin them in a static
      // index ({index, name}) or vendor the file locally first.
      if (!index && /^https?:/.test(spec)) {
        console.error(`refusing raw unpinned https:// plugin spec (pin it in a static index via 'codemode plugin add <name> --index <urlOrPath>', or vendor the file locally)`);
        process.exit(1);
      }
      if (!index && /^(github:)/.test(spec)) {
        console.error(`remote plugin specs are not fetched (pin by vendoring the file locally, then 'codemode plugin add <file>')`);
        process.exit(1);
      }
      if (!index && spec.startsWith("npm:") && !/^npm:[^@\s]+@[0-9]+\.[0-9]+\.[0-9]+(-[\w.-]+)?$/.test(spec)) {
        console.error(`npm plugin specs need an exact version: npm:pkg@1.2.3 (got ${spec})`);
        process.exit(1);
      }
      // Delegate install + contract verify to @orkestrate/tenon (--yes
      // doubles as overwrite confirm, matching the legacy CLI).
      const argv = [spec];
      if (index) argv.push("--index", index);
      if (p.flags.get("--yes") === true) argv.push("--yes", "--force");
      const res = await runMechanic(cli!.rt, "codemode", "add", argv, baseOpts);
      if (res.code !== 0) {
        console.error(`plugin add refused: ${mechanicErr(res.output)}`);
        process.exit(1);
      }
      const entry = res.data as { id: string; version: string };
      console.log(`added ${entry.id} (${entry.version})`);
      break;
    }
    case "remove": {
      const p = parseStrict(["plugin", "remove"], rawArgs.slice(1));
      const id = p.positionals[0];
      if (!id || p.positionals.length > 1) {
        console.error(`Usage: codemode plugin remove <id>.`);
        process.exit(1);
      }
      const res = await runMechanic(cli!.rt, "codemode", "remove", [id], baseOpts);
      if (res.code !== 0) {
        const msg = mechanicErr(res.output);
        if (/no installed part|E_NO_PART/.test(msg)) {
          console.error(`unknown plugin "${id}"`);
        } else {
          console.error(msg);
        }
        process.exit(1);
      }
      console.log(`removed ${id}`);
      break;
    }
    case "list": {
      const p = parseStrict(["plugin", "list"], rawArgs.slice(1));
      if (p.positionals.length > 0) {
        console.error(`Too many arguments. Run 'codemode plugin list --help' for usage.`);
        process.exit(1);
      }
      const res = await runMechanic(cli!.rt, "codemode", "list", [], baseOpts);
      if (res.code !== 0) {
        console.error(mechanicErr(res.output));
        process.exit(1);
      }
      const rows = ((res.data as Array<{ id: string; version?: string; source?: string; file?: string; enabled?: boolean }>) ?? []).map((r) => ({
        id: r.id,
        version: r.version && r.version !== "0.0.0" ? r.version : "?",
        source: r.source && r.source !== r.file ? r.source : "user file",
        enabled: r.enabled !== false,
      }));
      if (p.flags.get("--json") === true) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      if (rows.length === 0) {
        console.log(dim("No plugins installed."));
        console.log(dim("Install one: codemode plugin add ./my-part.ts"));
        return;
      }
      console.log(
        renderTable(
          [bold("PLUGIN"), bold("VERSION"), bold("SOURCE"), bold("STATUS")],
          rows.map((r) => [r.id, r.version, r.source, r.enabled ? green("enabled") : dim("disabled")]),
        ),
      );
      break;
    }
    case "enable":
    case "disable": {
      const p = parseStrict(["plugin", sub], rawArgs.slice(1));
      const id = p.positionals[0];
      if (!id || p.positionals.length > 1) {
        console.error(`Usage: codemode plugin ${sub} <id>.`);
        process.exit(1);
      }
      const res = await runMechanic(cli!.rt, "codemode", sub, [id], baseOpts);
      if (res.code !== 0) {
        console.error(mechanicErr(res.output));
        process.exit(1);
      }
      console.log(`${sub}d ${id}`);
      break;
    }
    case "update": {
      const p = parseStrict(["plugin", "update"], rawArgs.slice(1));
      const all = p.flags.get("--all") === true;
      const id = p.positionals[0];
      if ((id && all) || p.positionals.length > 1) {
        console.error(`Usage: codemode plugin update [<id>|--all].`);
        process.exit(1);
      }
      if (!id && !all) {
        console.error(`Usage: codemode plugin update [<id>|--all].`);
        process.exit(1);
      }
      const { existsSync: exists, copyFileSync } = await import("node:fs");
      const { resolve, join, basename } = await import("node:path");
      const { loadPartFile, sha256File } = await import("./tenon.ts");
      const { pluginsLockPath } = await import("./kernel/paths.ts");
      // Lock-format aware: reads legacy flat maps and tenon {format, parts}.
      const { readLock: tenonReadLock, writeLock: tenonWriteLock } = await import("@orkestrate/tenon");
      const lockOpts = { lockPath: pluginsLockPath() };
      const lock = tenonReadLock("codemode", lockOpts);
      const ids = all ? Object.keys(lock.parts) : [id!];
      const results: Array<{ id: string; updated: boolean; version: string }> = [];
      for (const pid of ids) {
        const e = lock.parts[pid];
        if (!e || !e.source || /^(github:|npm:|https?:)/.test(e.source)) {
          console.log(`skipped ${pid} (remote source — vendor locally)`);
          continue;
        }
        const src = resolve(e.source);
        if (!exists(src)) {
          console.log(`skipped ${pid} (missing ${e.source})`);
          continue;
        }
        try {
          const def = await loadPartFile(src);
          // New-format entries store the absolute installed path in `file`;
          // legacy entries store a basename.
          const destName = e.file ? basename(e.file) : basename(src);
          const dest = join(userPartsDir(), destName);
          copyFileSync(src, dest);
          lock.parts[pid] = { ...e, version: def.version, sha256: sha256File(dest), installedAt: new Date().toISOString() };
          results.push({ id: pid, updated: true, version: def.version });
        } catch (err) {
          console.error(`update failed for ${pid}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      tenonWriteLock("codemode", lock, lockOpts);
      for (const r of results) console.log(`${r.updated ? "updated" : "unchanged"} ${r.id} (${r.version})`);
      break;
    }
  }
  } finally {
    await cli?.close().catch(() => {});
  }
}


function stripForCheck(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "__daemon-start") {
    const httpIdx = argv.indexOf("--http");
    const httpPort = httpIdx >= 0 ? Number(argv[httpIdx + 1]) || undefined : undefined;
    const servers = loadServers();
    const daemon = new Daemon(servers, process.env);
    await daemon.listen(httpPort ? { httpPort } : {});
    const shutdown = async () => {
      await daemon.stop().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    await new Promise(() => {});
    return;
  }

  const { rest, configPath } = extractGlobalConfig(argv);
  const cmd = rest[0];
  let rawRest = rest.slice(1);

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    printTopHelp();
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(VERSION);
    return;
  }

  const canonical = resolveCommandName(cmd);
  const known = findSpec([canonical]) !== null || canonical === "bench";
  if (!known) {
    const { suggestMatches } = await import("./catalog.ts");
    const names = ["list", "add", "rm", "import", "refresh", "exec", "mcp", "serve", "restart", "login", "logout", "auth", "setup", "doctor", "skill", "trust", "untrust", "inspect", "eject", "swap", "share", "verify", "plugin"];
    const sug = suggestMatches(cmd, names);
    console.error(`unknown command: ${cmd}${sug.length ? ` (did you mean: ${sug.join(", ")})?` : ""}\nRun 'codemode --help' for usage.`);
    process.exit(1);
  }

  // Inject global --config when the subcommand accepts it and none was given.
  const maybeInject = (path: string[]): string[] => {
    if (!configPath) return rawRest;
    const spec = findSpec(path);
    if (!spec) return rawRest;
    if (!spec.options.some((o) => o.flags.includes("--config"))) return rawRest;
    if (rawRest.includes("--config") || rawRest.includes("-c")) return rawRest;
    return [...rawRest, "--config", configPath];
  };

  switch (canonical) {
    case "mcp": {
      const p = parseStrict(["mcp"], maybeInject(["mcp"]));
      await cmdMcp(p);
      break;
    }
    case "serve": {
      const p = parseStrict(["serve"], maybeInject(["serve"]));
      await cmdServe(p);
      break;
    }
    case "import": {
      const p = parseStrict(["import"], rawRest);
      await cmdImport(p);
      break;
    }
    case "setup": {
      const p = parseStrict(["setup"], rawRest);
      await cmdSetup(p);
      break;
    }
    case "list": {
      const p = parseStrict(["list"], maybeInject(["list"]));
      await cmdList(p);
      break;
    }
    case "sync":
    case "refresh": {
      const p = parseStrict(["refresh"], maybeInject(["refresh"]));
      await cmdSyncAlias(p);
      break;
    }
    case "add": {
      const dashIdx = rawRest.indexOf("--");
      const before = dashIdx >= 0 ? rawRest.slice(0, dashIdx) : rawRest;
      const p = parseStrict(["add"], rawRest);
      await cmdAdd(p, before);
      break;
    }
    case "rm": {
      const p = parseStrict(["rm"], rawRest);
      await cmdRm(p);
      break;
    }
    case "restart": {
      const p = parseStrict(["restart"], rawRest);
      await cmdRestart(p);
      break;
    }
    case "login": {
      const p = parseStrict(["login"], maybeInject(["login"]));
      if (p.positionals.length > 1) {
        console.error(`Too many arguments. Run 'codemode login --help' for usage.`);
        process.exit(1);
      }
      await handleLogin(p.positionals[0], p);
      break;
    }
    case "logout": {
      const p = parseStrict(["logout"], rawRest);
      if (p.positionals.length > 1) {
        console.error(`Too many arguments. Run 'codemode logout --help' for usage.`);
        process.exit(1);
      }
      await handleLogout(p.positionals[0]);
      break;
    }
    case "auth": {
      await cmdAuth(rawRest);
      break;
    }
    case "exec": {
      const p = parseStrict(["exec"], maybeInject(["exec"]));
      await cmdExec(p);
      break;
    }
    case "doctor": {
      const p = parseStrict(["doctor"], maybeInject(["doctor"]));
      await cmdDoctor(p);
      break;
    }
    case "skill": {
      const p = parseStrict(["skill"], rawRest);
      await cmdSkill(p);
      break;
    }
    case "trust": {
      const p = parseStrict(["trust"], rawRest);
      await cmdTrust(p);
      break;
    }
    case "untrust": {
      const p = parseStrict(["untrust"], rawRest);
      await cmdUntrust(p);
      break;
    }
    case "inspect": {
      const p = parseStrict(["inspect"], maybeInject(["inspect"]));
      await cmdInspect(p);
      break;
    }
    case "eject": {
      const p = parseStrict(["eject"], rawRest);
      await cmdEject(p);
      break;
    }
    case "verify": {
      const p = parseStrict(["verify"], rawRest);
      await cmdVerify(p);
      break;
    }
    case "swap": {
      const p = parseStrict(["swap"], maybeInject(["swap"]));
      await cmdSwap(p);
      break;
    }
    case "share": {
      const p = parseStrict(["share"], maybeInject(["share"]));
      await cmdShare(p);
      break;
    }
    case "plugin": {
      await cmdPlugin(rawRest);
      break;
    }
    case "bench": {
      const { runBench } = await import("./bench.ts");
      await runBench();
      break;
    }
    default:
      console.error(`unknown command: ${cmd}\nRun 'codemode --help' for usage.`);
      process.exit(1);
  }
}

// Only run the CLI when executed directly (`bun src/index.ts ...`).
// Importing the package root (which re-exports ./sdk) must not read argv,
// print help, or exit the host process.
if (import.meta.main) {
  await main();
}
