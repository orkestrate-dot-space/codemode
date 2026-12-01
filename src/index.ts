#!/usr/bin/env bun
// src/index.ts — codemode CLI (declarative help + strict flags + clean subcommands).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
    await proxyStdioToDaemon();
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

async function proxyStdioToDaemon(): Promise<void> {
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
        try {
          const res = await fetch("http://localhost/rpc", {
            unix: sock,
            method: "POST",
            headers: { "content-type": "application/json", "x-codemode-session": sessionId, "x-codemode-cwd": cwd },
            body: line,
          } as unknown as RequestInit);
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
    const names = ["list", "add", "rm", "import", "refresh", "exec", "mcp", "serve", "restart", "login", "logout", "auth", "setup", "doctor", "skill", "trust", "untrust"];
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

await main();
