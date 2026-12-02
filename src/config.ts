// src/config.ts — normalized server configs, layered loading,
// runtime-only placeholder expansion, 5-harness importers, self-wrap guard.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ensureDir700,
  explicitConfigPath,
  globalConfigCandidates,
  globalConfigPath as kernelGlobalConfigPath,
  globalDir as kernelGlobalDir,
  legacyGlobalConfigPath as kernelLegacyGlobalConfigPath,
  legacyLocalConfigPath as kernelLegacyLocalConfigPath,
  localConfigCandidates,
  localConfigPath as kernelLocalConfigPath,
  hasLocalConfig as kernelHasLocalConfig,
  trustedCandidates,
  trustedPath as kernelTrustedPath,
  writeFile600,
} from "./kernel/paths.ts";

export function trustedStorePath(): string {
  return kernelTrustedPath();
}

/** Legacy v0.1.0 trusted store (read via fallback only). */
export function legacyTrustedStorePath(): string {
  const c = trustedCandidates();
  return c[0]!;
}

type TrustedFile = { version: 1; trusted: string[] };

function readTrustedFile(p: string): Set<string> | null {
  try {
    if (!existsSync(p)) return null;
    const raw = readFileSync(p, "utf8");
    if (!raw.trim()) return null;
    const v = JSON.parse(raw) as TrustedFile;
    if (!v || v.version !== 1 || !Array.isArray(v.trusted)) return null;
    return new Set(v.trusted.map((s) => String(s)));
  } catch {
    return null;
  }
}

function loadTrustedSet(): Set<string> {
  // New store wins; legacy is a non-destructive read fallback.
  for (const p of trustedCandidates()) {
    const s = readTrustedFile(p);
    if (s) return s;
  }
  return new Set();
}

function saveTrustedSet(set: Set<string>): void {
  const p = trustedStorePath();
  ensureDir700(dirname(p));
  const doc: TrustedFile = { version: 1, trusted: [...set].sort() };
  writeFile600(p, JSON.stringify(doc, null, 2));
}

export function isProjectTrusted(cwd: string): boolean {
  try {
    const r = resolve(cwd);
    return loadTrustedSet().has(r);
  } catch {
    return false;
  }
}

export function trustProject(cwd: string): void {
  const r = resolve(cwd);
  const s = loadTrustedSet();
  s.add(r);
  saveTrustedSet(s);
}

export function untrustProject(cwd: string): boolean {
  const r = resolve(cwd);
  const s = loadTrustedSet();
  const had = s.has(r);
  if (had) {
    s.delete(r);
    saveTrustedSet(s);
  }
  return had;
}

export function hasUntrustedLocalConfig(cwd: string): boolean {
  try {
    if (!kernelHasLocalConfig(cwd)) return false;
    return !isProjectTrusted(cwd);
  } catch {
    return false;
  }
}

export type BaseServerFields = {
  enabled?: boolean;
  timeoutMs?: number;
  allowTools?: string[];
  denyTools?: string[];
  readOnlyTools?: string[];
  isolation?: "shared" | "per-session";
  oauth?: { clientId?: string; clientSecret?: string; scopes?: string[] } | false;
};

export type StdioServerConfig = BaseServerFields & {
  kind: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
};

export type HttpServerConfig = BaseServerFields & {
  kind: "http";
  url: string;
  headers?: Record<string, string>;
};

export type ServerConfig = StdioServerConfig | HttpServerConfig;
export type ServerMap = Record<string, ServerConfig>;

export const CODEMODE_DEPTH_ENV = "ORKESTRATE_CODEMODE_DEPTH";
export const CODEMODE_DEPTH_HEADER = "x-orkestrate-codemode-depth";
export const MAX_CODEMODE_DEPTH = 2;

export function currentDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[CODEMODE_DEPTH_ENV];
  const n = raw == null || raw === "" ? 0 : Number.parseInt(String(raw), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function depthEnvForChild(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const d = currentDepth(env);
  return { [CODEMODE_DEPTH_ENV]: String(d + 1) };
}

export function depthHeadersForChild(
  headers: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const d = currentDepth(env);
  return { ...headers, [CODEMODE_DEPTH_HEADER]: String(d + 1) };
}

/** Refuse recursion when depth >= 2. Returns true when the call must be refused. */
export function isRecursionRefused(env: NodeJS.ProcessEnv = process.env): boolean {
  return currentDepth(env) >= MAX_CODEMODE_DEPTH;
}

export function isSelfWrapName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === "codemode" || n === "@orkestrate/codemode" || n.includes("codemode");
}

// ---------------------------------------------------------------------------
// Placeholder expansion (runtime-only, in memory)
// ---------------------------------------------------------------------------

const ENV_BRACE_RE = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_DOLLAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const FILE_REF_RE = /\{file:([^}]+)\}/g;

/** Expand {env:VAR}, ${VAR} / $VAR, and {file:<path>} strictly in memory. Missing => "". */
export function resolveEnvPlaceholders<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof value === "string") {
    let out = value.replace(ENV_BRACE_RE, (_m, name: string) => env[name] ?? "");
    out = out.replace(ENV_DOLLAR_RE, (_m, b: string, plain: string) => env[b ?? plain] ?? "");
    out = out.replace(FILE_REF_RE, (_m, p1: string) => {
      try {
        let fp = String(p1 ?? "").trim();
        if (fp.startsWith("~/")) fp = join(homedir(), fp.slice(2));
        if (!existsSync(fp)) return "";
        return readFileSync(fp, "utf8").trim();
      } catch {
        return "";
      }
    });
    return out as T;
  }
  if (Array.isArray(value)) return value.map((v) => resolveEnvPlaceholders(v, env)) as T;
  if (value && typeof value === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) o[k] = resolveEnvPlaceholders(v, env);
    return o as T;
  }
  return value;
}

/** Redact literal credential-looking header values for CLI/bench summaries. */
const SENSITIVE_QUERY_RE = /key|token|secret|auth|pass|sig|credential/i;
const PLACEHOLDER_RE = /\{env:[^}]+\}|\{file:[^}]+\}|\$\{[^}]+\}/;

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    let dirty = false;
    if (u.username || u.password) {
      u.username = "<redacted>";
      u.password = "";
      dirty = true;
    }
    const entries = [...u.searchParams.entries()];
    for (const [k, v] of entries) {
      if (SENSITIVE_QUERY_RE.test(k) && v && !PLACEHOLDER_RE.test(v)) {
        u.searchParams.set(k, "<redacted>");
        dirty = true;
      }
    }
    return dirty ? u.toString() : url;
  } catch {
    return url
      .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/@\s]+)@/g, "$1<redacted>@")
      .replace(/([?&][^=&#\s]*?(?:key|token|secret|auth|pass|sig|credential)[^=&#\s]*=)([^&#\s]+)/gi, (m, pre: string, val: string) => {
        if (PLACEHOLDER_RE.test(val)) return m;
        return `${pre}<redacted>`;
      });
  }
}
export function redactHeaders(headers: Record<string, string> = {}): Record<string, string> {
  const sensitive = /auth|token|key|secret|cookie|session|bearer/i;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (sensitive.test(k)) {
      // Preserve placeholders, redact literals.
      if (/\{env:[^}]+\}|\{file:[^}]+\}|\$\{[^}]+\}/.test(v)) out[k] = v;
      else out[k] = "<redacted>";
    } else out[k] = v;
  }
  return out;
}

/** True when a value is already a placeholder reference (never a literal secret). */
export function isPlaceholderRef(v: string): boolean {
  return /\{env:[^}]+\}|\{file:[^}]+\}|\$\{[^}]+\}/.test(v);
}

/** Placeholder name for a scrubbed credential field. */
export function placeholderFor(server: string, field: string): string {
  return `{env:CODEMODE_${server.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${field.toUpperCase().replace(/[^A-Z0-9]/g, "_")}}`;
}

const STDIO_SENSITIVE_KEY = /key|token|secret|password|auth/i;

/**
 * Scrub a full server map for `--write`: HTTP credential headers AND stdio
 * env entries with sensitive keys become `{env:CODEMODE_<SERVER>_<KEY>}`
 * placeholders. Returns the scrubbed map + list of scrubbed `server.field`.
 */
export function scrubServerMapForWrite(servers: ServerMap): { scrubbed: ServerMap; scrubbedFields: string[] } {
  const out: ServerMap = {};
  const scrubbedFields: string[] = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg.kind === "http") {
      const headers = { ...(cfg.headers ?? {}) };
      for (const [hk, hv] of Object.entries(headers)) {
        if (/auth|token|key|secret|cookie|session|bearer/i.test(hk) && hv && !isPlaceholderRef(hv)) {
          headers[hk] = placeholderFor(name, hk);
          scrubbedFields.push(`${name}.${hk}`);
        }
      }
      let url = cfg.url;
      try {
        const u = new URL(cfg.url);
        let changed = false;
        for (const [qk, qv] of [...u.searchParams.entries()]) {
          if (SENSITIVE_QUERY_RE.test(qk) && qv && !PLACEHOLDER_RE.test(qv)) {
            u.searchParams.set(qk, placeholderFor(name, qk));
            scrubbedFields.push(`${name}.${qk}`);
            changed = true;
          }
        }
        if (changed) url = u.toString();
      } catch {
        // Fallback for URLs with unparseable placeholders: regex scrub.
        url = url.replace(/([?&][^=&#\s]*?(?:key|token|secret|auth|pass|sig|credential)[^=&#\s]*=)([^&#\s]+)/gi, (m, pre: string, val: string) => {
          if (PLACEHOLDER_RE.test(val)) return m;
          return `${pre}${placeholderFor(name, "query")}`;
        });
        if (url !== cfg.url && !scrubbedFields.includes(`${name}.query`)) scrubbedFields.push(`${name}.query`);
      }
      out[name] = { ...cfg, url, headers };
    } else {
      const env = { ...(cfg.env ?? {}) };
      for (const [ek, ev] of Object.entries(env)) {
        if (STDIO_SENSITIVE_KEY.test(ek) && ev && !isPlaceholderRef(ev)) {
          env[ek] = placeholderFor(name, ek);
          scrubbedFields.push(`${name}.${ek}`);
        }
      }
      out[name] = { ...cfg, env };
    }
  }
  return { scrubbed: out, scrubbedFields };
}

// ---------------------------------------------------------------------------
// Layered loading: ~/.config/orkestrate/codemode.json -> .codemode.json -> --config
// ---------------------------------------------------------------------------

export function globalConfigPath(): string {
  return kernelGlobalConfigPath();
}

/** Legacy v0.1.0 global config (read via fallback only). */
export function legacyGlobalConfigPath(): string {
  return kernelLegacyGlobalConfigPath();
}

/** Canonical global dir: ~/.config/orkestrate/codemode/ */
export function globalDir(): string {
  return kernelGlobalDir();
}

export function localConfigPath(cwd = process.cwd()): string {
  return kernelLocalConfigPath(cwd);
}

/** Legacy v0.1.0 local config: <cwd>/.codemode.json (read via fallback only). */
export function legacyLocalConfigPath(cwd = process.cwd()): string {
  return kernelLegacyLocalConfigPath(cwd);
}

/** True when either the new or the legacy local config exists. */
export function hasLocalConfig(cwd = process.cwd()): boolean {
  return kernelHasLocalConfig(cwd);
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8");
    if (!raw.trim()) return null;
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function extractServers(doc: Record<string, unknown> | null): ServerMap {
  if (!doc) return {};
  // Accept ALL common shapes:
  // { mcpServers }, { servers }, { mcp: { servers, ... } },
  // and flat top-level { "<name>": { url | serverUrl | command } }.
  const candidates: Record<string, unknown>[] = [];
  for (const k of ["mcpServers", "servers"] as const) {
    const v = doc[k];
    if (v && typeof v === "object" && !Array.isArray(v)) candidates.push(v as Record<string, unknown>);
  }
  const mcp = (doc["mcp"] ?? {}) as Record<string, unknown>;
  if (mcp && typeof mcp === "object" && !Array.isArray(mcp)) {
    // { mcp: { servers: {...} } } — nested servers map.
    const nested = (mcp as Record<string, unknown>)["servers"];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      candidates.push(nested as Record<string, unknown>);
    }
    // { mcp: { "<name>": {...}, ... } } — server entries directly under mcp.
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(mcp)) {
      if (k === "servers") continue;
      if (v && typeof v === "object" && !Array.isArray(v)) rest[k] = v;
    }
    if (Object.keys(rest).length > 0) candidates.push(rest);
  }
  // Flat top-level: { "<name>": { url | serverUrl | command | ... } }.
  // Only pick entries that look like a server config (never require "kind").
  const reserved = new Set(["mcpServers", "servers", "mcp"]);
  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (reserved.has(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const r = v as Record<string, unknown>;
      if (
        typeof r["url"] === "string" ||
        typeof r["serverUrl"] === "string" ||
        typeof r["command"] === "string" ||
        Array.isArray(r["command"])
      ) {
        flat[k] = v;
      }
    }
  }
  if (Object.keys(flat).length > 0) candidates.push(flat);
  const out: ServerMap = {};
  for (const m of candidates) {
    for (const [name, raw] of Object.entries(m)) {
      if (name === "servers") continue;
      const norm = normalizeServerConfig(raw);
      if (norm) out[name] = norm;
    }
  }
  return out;
}

export function normalizeServerConfig(raw: unknown): ServerConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const enabled = r["disabled"] === true ? false : r["enabled"] !== false;
  const isolation: "shared" | "per-session" =
    r["isolation"] === "per-session" ? "per-session" : "shared";
  let oauth: { clientId?: string; clientSecret?: string; scopes?: string[] } | false | undefined;
  if (r["oauth"] === false) oauth = false;
  else if (r["oauth"] && typeof r["oauth"] === "object" && !Array.isArray(r["oauth"])) {
    const o = r["oauth"] as Record<string, unknown>;
    oauth = {
      ...(typeof o["clientId"] === "string" ? { clientId: o["clientId"] as string } : {}),
      ...(typeof o["clientSecret"] === "string" ? { clientSecret: o["clientSecret"] as string } : {}),
      ...(Array.isArray(o["scopes"]) ? { scopes: (o["scopes"] as unknown[]).map(String) } : {}),
    };
  }
  const base = { enabled, isolation, ...(oauth !== undefined ? { oauth } : {}) };
  if (typeof r["url"] === "string" || typeof r["serverUrl"] === "string") {
    const url = String(r["url"] ?? r["serverUrl"]);
    const headers = (r["headers"] ?? r["http_headers"] ?? r["httpHeaders"] ?? {}) as Record<string, string>;
    return {
      kind: "http",
      url,
      headers: headers && typeof headers === "object" ? { ...headers } : {},
      timeoutMs: typeof r["timeoutMs"] === "number" ? r["timeoutMs"] : undefined,
      allowTools: Array.isArray(r["allowTools"]) ? [...(r["allowTools"] as string[])] : undefined,
      denyTools: Array.isArray(r["denyTools"]) ? [...(r["denyTools"] as string[])] : undefined,
      readOnlyTools: Array.isArray(r["readOnlyTools"]) ? [...(r["readOnlyTools"] as string[])] : undefined,
      ...base,
    };
  }
  // OpenCode "local" format: command may be string[] -> arr[0] + arr.slice(1).
  let command: string | null = null;
  let prefixArgs: string[] = [];
  if (typeof r["command"] === "string") {
    command = r["command"] as string;
  } else if (Array.isArray(r["command"]) && (r["command"] as unknown[]).length > 0) {
    const arr = (r["command"] as unknown[]).map((v) => String(v));
    command = arr[0]!;
    prefixArgs = arr.slice(1);
  }
  if (command) {
    const envRaw = (r["env"] ?? r["environment"] ?? {}) as Record<string, string>;
    const env = envRaw && typeof envRaw === "object" ? { ...envRaw } : {};
    const declaredArgs = Array.isArray(r["args"]) ? [...(r["args"] as string[])] : [];
    return {
      kind: "stdio",
      command,
      args: [...prefixArgs, ...declaredArgs],
      env,
      cwd: typeof r["cwd"] === "string" ? (r["cwd"] as string) : undefined,
      timeoutMs: typeof r["timeoutMs"] === "number" ? r["timeoutMs"] : undefined,
      allowTools: Array.isArray(r["allowTools"]) ? [...(r["allowTools"] as string[])] : undefined,
      denyTools: Array.isArray(r["denyTools"]) ? [...(r["denyTools"] as string[])] : undefined,
      readOnlyTools: Array.isArray(r["readOnlyTools"]) ? [...(r["readOnlyTools"] as string[])] : undefined,
      ...base,
    };
  }
  return null;
}

export type LoadOptions = {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  trustLocal?: boolean;
};

/** Load & merge configs. NOTE: placeholders are NOT expanded here (runtime-only). */
export function loadConfig(opts: LoadOptions = {}): ServerMap {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  // Ordered low -> high precedence; later files win. New canonical paths
  // override their legacy fallbacks; explicit --config wins over everything.
  const paths: string[] = [...globalConfigCandidates()];
  const allowLocal = opts.trustLocal === true || isProjectTrusted(cwd);
  if (allowLocal) paths.push(...localConfigCandidates(cwd));
  const explicit = opts.configPath ?? explicitConfigPath(env);
  if (explicit) paths.push(resolve(explicit));
  let merged: ServerMap = {};
  for (const p of paths) {
    const doc = readJsonFile(p);
    if (!doc) continue;
    Object.assign(merged, extractServers(doc));
  }
  // Self-wrapping guard on merged result.
  for (const name of Object.keys(merged)) {
    if (isSelfWrapName(name)) delete merged[name];
  }
  return merged;
}

/** Ordered config file paths consulted by loadConfig (global -> local -> explicit). */
export function resolveConfigPaths(opts: LoadOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const paths: string[] = [...globalConfigCandidates()];
  const allowLocal = opts.trustLocal === true || isProjectTrusted(cwd);
  if (allowLocal) paths.push(...localConfigCandidates(cwd));
  const explicit = opts.configPath ?? explicitConfigPath(env);
  if (explicit) paths.push(resolve(explicit));
  return paths;
}

/** Fast stat-based fingerprint (mtimeMs + size, microseconds). No file reads. */
export function configFingerprint(opts: LoadOptions = {}): string {
  const parts: string[] = [];
  for (const p of resolveConfigPaths(opts)) {
    try {
      const st = statSync(p);
      parts.push(`${p}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${p}:-:-`);
    }
  }
  return parts.join("|");
}

/** Atomic config edit: add/update a server (preserves placeholders, .tmp + rename). */
export function addServerToConfig(
  name: string,
  cfg: ServerConfig,
  filePath?: string,
): string {
  const dest = filePath ?? globalConfigPath();
  ensureDir700(dirname(dest));
  let doc: Record<string, unknown> = {};
  try {
    const raw = readFileSync(dest, "utf8");
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") doc = parsed as Record<string, unknown>;
    }
  } catch { /* missing or malformed -> start fresh but preserve if parseable */ }
  // Prefer writing under existing top-level key if present.
  let targetKey = "mcpServers";
  let target: Record<string, unknown>;
  if (doc["mcpServers"] && typeof doc["mcpServers"] === "object") {
    target = doc["mcpServers"] as Record<string, unknown>;
  } else if (doc["servers"] && typeof doc["servers"] === "object") {
    targetKey = "servers";
    target = doc["servers"] as Record<string, unknown>;
  } else if (doc["mcp"] && typeof doc["mcp"] === "object") {
    const m = doc["mcp"] as Record<string, unknown>;
    if (m["servers"] && typeof m["servers"] === "object") {
      targetKey = "mcp.servers";
      target = m["servers"] as Record<string, unknown>;
    } else {
      targetKey = "mcp";
      target = m;
    }
  } else {
    target = {};
    (doc as Record<string, unknown>)[targetKey] = target;
  }
  target[name] = cfg as unknown as Record<string, unknown>;
  if (targetKey === "mcp.servers") {
    (doc["mcp"] as Record<string, unknown>)["servers"] = target;
  } else {
    (doc as Record<string, unknown>)[targetKey] = target;
  }
  const tmp = dest + ".tmp";
  writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
  renameSync(tmp, dest);
  return dest;
}

/** Atomic config edit: remove a server from every known section. */
export function removeServerFromConfig(name: string, filePath?: string): string {
  const dest = filePath ?? globalConfigPath();
  ensureDir700(dirname(dest));
  let doc: Record<string, unknown> = {};
  try {
    const raw = readFileSync(dest, "utf8");
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") doc = parsed as Record<string, unknown>;
    }
  } catch { return dest; }
  const sections: Record<string, unknown>[] = [];
  if (doc["mcpServers"] && typeof doc["mcpServers"] === "object") sections.push(doc["mcpServers"] as Record<string, unknown>);
  if (doc["servers"] && typeof doc["servers"] === "object") sections.push(doc["servers"] as Record<string, unknown>);
  if (doc["mcp"] && typeof doc["mcp"] === "object") {
    const m = doc["mcp"] as Record<string, unknown>;
    sections.push(m);
    if (m["servers"] && typeof m["servers"] === "object") sections.push(m["servers"] as Record<string, unknown>);
  }
  // Flat top-level entry.
  sections.push(doc);
  for (const s of sections) delete (s as Record<string, unknown>)[name];
  const tmp = dest + ".tmp";
  writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
  renameSync(tmp, dest);
  return dest;
}

// ---------------------------------------------------------------------------
// Harness importers
// ---------------------------------------------------------------------------

export type Harness = "opencode" | "claude" | "codex" | "antigravity" | "fx";

function home(base?: string, ...parts: string[]): string {
  return join(base ?? homedir(), ...parts);
}

function tryRead(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function parseTomlSectionMaps(toml: string, sectionPrefix: string): Record<string, Record<string, unknown>> {
  // Minimal TOML parser sufficient for [mcp_servers.<name>] blocks:
  // string/bool/number scalars, arrays of strings, inline tables, and dotted
  // subsections like [mcp_servers.<name>.env] / .http_headers.
  const out: Record<string, Record<string, unknown>> = {};
  const ensure = (name: string): Record<string, unknown> => (out[name] ??= {});
  let current: string | null = null; // "<server>" or "<server>.<sub>"
  for (const rawLine of toml.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      const name = sec[1].trim();
      if (name === sectionPrefix || name.startsWith(sectionPrefix + ".")) {
        current = name.slice(sectionPrefix.length).replace(/^\./, "").replace(/^"|"$/g, "") || null;
      } else current = null;
      continue;
    }
    if (!current) continue;
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!kv) continue;
    const top = current.split(".")[0]!;
    const sub = current.split(".").slice(1);
    const target = sub.length > 0 ? ((ensure(top)[sub.join(".")] ??= {}) as Record<string, unknown>) : ensure(top);
    if (target && typeof target === "object" && !Array.isArray(target)) {
      (target as Record<string, unknown>)[kv[1]] = parseTomlValue(kv[2].trim());
    }
  }
  return out;
}

function parseTomlValue(raw: string): unknown {
  const t = raw.trim().replace(/,$/, "");
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((p) => parseTomlValue(p));
  }
  if (t.startsWith("{") && t.endsWith("}")) {
    const inner = t.slice(1, -1).trim();
    const o: Record<string, unknown> = {};
    if (!inner) return o;
    for (const part of splitTopLevel(inner, ",")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const k = part.slice(0, eq).trim().replace(/^"|"$/g, "").replace(/^'|'$/g, "");
      o[k] = parseTomlValue(part.slice(eq + 1).trim());
    }
    return o;
  }
  return t;
}

function splitTopLevel(s: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") depth--;
    if (c === sep && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur) parts.push(cur);
  return parts;
}

function tomlStr(v: unknown): string {
  return typeof v === "string" ? v : String(v ?? "");
}

export function importFromOpencode(homeDir?: string, opts?: { global?: boolean }): ServerMap {
  const out: ServerMap = {};
  const globalOnly = opts?.global === true;
  const candidates = globalOnly
    ? [home(homeDir, ".config", "opencode", "opencode.json")]
    : [
      home(homeDir, ".config", "opencode", "opencode.json"),
      join(process.cwd(), "opencode.json"),
      join(process.cwd(), ".opencode", "opencode.json"),
    ];
  const collect = (servers: Record<string, unknown>): void => {
    for (const [name, cfg] of Object.entries(servers)) {
      if (name === "servers" || isSelfWrapName(name)) continue;
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
      const norm = normalizeServerConfig(cfg);
      if (norm) out[name] = norm;
    }
  };
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) continue;
    try {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const mcpObj = doc["mcp"];
      if (mcpObj && typeof mcpObj === "object" && !Array.isArray(mcpObj)) {
        // OpenCode format: collect BOTH direct entries under `mcp`
        // (skipping "servers" + non-server objects) AND nested `mcp.servers`.
        const m = mcpObj as Record<string, unknown>;
        const { servers: nested, ...direct } = m;
        collect(direct as Record<string, unknown>);
        if (nested && typeof nested === "object" && !Array.isArray(nested)) {
          collect(nested as Record<string, unknown>);
        }
        // Also merge legacy keys if present alongside `mcp`.
        for (const k of ["mcp_servers", "mcpServers"] as const) {
          const v = doc[k];
          if (v && typeof v === "object" && !Array.isArray(v)) collect(v as Record<string, unknown>);
        }
      } else {
        const servers = (doc["mcp_servers"] ?? doc["mcpServers"] ?? doc["mcp"] ?? {}) as Record<string, unknown>;
        if (servers && typeof servers === "object" && !Array.isArray(servers)) collect(servers);
      }
    } catch { /* ignore */ }
  }
  return out;
}

export function importFromClaude(homeDir?: string): ServerMap {
  const out: ServerMap = {};
  const candidates = [home(homeDir, ".claude.json"), join(process.cwd(), ".mcp.json")];
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) continue;
    try {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const servers = (doc["mcpServers"] ?? {}) as Record<string, unknown>;
      for (const [name, cfg] of Object.entries(servers)) {
        if (isSelfWrapName(name)) continue;
        const norm = normalizeServerConfig(cfg);
        if (norm) out[name] = norm;
      }
    } catch { /* ignore */ }
  }
  return out;
}

export function importFromAntigravity(homeDir?: string): ServerMap {
  // Antigravity (Gemini harness): ~/.gemini/config/mcp_config.json mcpServers incl. serverUrl.
  const out: ServerMap = {};
  const candidates = [
    home(homeDir, ".gemini", "config", "mcp_config.json"),
    home(homeDir, ".config", "gemini", "mcp_config.json"),
    join(process.cwd(), ".gemini", "mcp_config.json"),
  ];
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) continue;
    try {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const servers = (doc["mcpServers"] ?? {}) as Record<string, unknown>;
      for (const [name, cfg] of Object.entries(servers)) {
        if (isSelfWrapName(name)) continue;
        // serverUrl variant -> normalize handles it.
        const norm = normalizeServerConfig(cfg);
        if (norm) out[name] = norm;
      }
    } catch { /* ignore */ }
  }
  return out;
}

export function importFromFx(homeDir?: string): ServerMap {
  const out: ServerMap = {};
  const candidates = [home(homeDir, ".fx", "settings.json"), join(process.cwd(), ".mcp.json")];
  for (const p of candidates) {
    const raw = tryRead(p);
    if (!raw) continue;
    try {
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const servers = (doc["mcpServers"] ?? doc["mcp_servers"] ?? doc["mcp"] ?? {}) as Record<string, unknown>;
      // fx settings may nest under "mcp": { "servers": {...} }
      const nested = (servers["servers"] ?? null) as Record<string, unknown> | null;
      const flat = nested && typeof nested === "object" ? nested : servers;
      for (const [name, cfg] of Object.entries(flat)) {
        if (name === "servers" || isSelfWrapName(name)) continue;
        const norm = normalizeServerConfig(cfg);
        if (norm) out[name] = norm;
      }
    } catch { /* ignore */ }
  }
  return out;
}

export function importFromCodex(homeDir?: string): ServerMap {
  const out: ServerMap = {};
  const raw = tryRead(home(homeDir, ".codex", "config.toml"));
  if (!raw) return out;
  try {
    const sections = parseTomlSectionMaps(raw, "mcp_servers");
    for (const [name, kv] of Object.entries(sections)) {
      if (isSelfWrapName(name)) continue;
      const command = kv["command"] !== undefined ? tomlStr(kv["command"]) : undefined;
      const url = kv["url"] ?? kv["server_url"] ?? kv["serverUrl"];
      const asRecord = (v: unknown): Record<string, string> => {
        if (!v || typeof v !== "object" || Array.isArray(v)) return {};
        const o: Record<string, string> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (typeof val === "string") o[k] = val;
        }
        return o;
      };
      if (url !== undefined) {
        const headers: Record<string, string> = {
          ...asRecord(kv["http_headers"] ?? kv["headers"]),
        };
        const bearerVar = kv["bearer_token_env_var"];
        if (typeof bearerVar === "string" && bearerVar) {
          headers["authorization"] = `{env:${bearerVar}}`;
        }
        out[name] = { kind: "http", url: tomlStr(url), headers, enabled: true };
      } else if (command) {
        const env: Record<string, string> = { ...asRecord(kv["env"]) };
        const argsRaw = kv["args"];
        const args = Array.isArray(argsRaw) ? argsRaw.map((a) => tomlStr(a)) : [];
        out[name] = { kind: "stdio", command, args, env, enabled: true };
      }
    }
  } catch { /* ignore */ }
  return out;
}

export function importFromHarness(h: Harness | "auto", homeDir?: string, opts?: { global?: boolean }): ServerMap {
  if (h === "opencode") return importFromOpencode(homeDir, opts);
  if (h === "claude") return importFromClaude(homeDir);
  if (h === "codex") return importFromCodex(homeDir);
  if (h === "antigravity") return importFromAntigravity(homeDir);
  if (h === "fx") return importFromFx(homeDir);
  return {
    ...importFromOpencode(homeDir),
    ...importFromClaude(homeDir),
    ...importFromCodex(homeDir),
    ...importFromAntigravity(homeDir),
    ...importFromFx(homeDir),
  };
}

// ---------------------------------------------------------------------------
// printHarnessConfig: copy-paste snippets for all 5 harnesses
// ---------------------------------------------------------------------------

export function printHarnessConfig(harness: Harness, opts: { httpUrl?: string } = {}): string {
  const hasHttp = opts.httpUrl !== undefined;
  const url = opts.httpUrl ?? "http://127.0.0.1:3779/mcp";
  switch (harness) {
    case "opencode":
      if (hasHttp) {
        return JSON.stringify({ mcp: { codemode: { type: "remote", url } } }, null, 2);
      }
      return JSON.stringify(
        { mcp: { codemode: { type: "local", command: ["codemode", "mcp"], enabled: true } } },
        null, 2,
      );
    case "claude":
      return JSON.stringify(
        { mcpServers: { codemode: { command: "codemode", args: ["mcp"] } } },
        null, 2,
      );
    case "codex":
      return `[mcp_servers.codemode]\ncommand = "codemode"\nargs = ["mcp"]\n`;
    case "antigravity":
      if (hasHttp) return JSON.stringify({ mcpServers: { codemode: { serverUrl: url } } }, null, 2);
      return JSON.stringify({ mcpServers: { codemode: { command: "codemode", args: ["mcp"] } } }, null, 2);
    case "fx":
      if (hasHttp) return JSON.stringify({ mcpServers: { codemode: { url } } }, null, 2);
      return JSON.stringify({ mcpServers: { codemode: { command: "codemode", args: ["mcp"] } } }, null, 2);
  }
}
