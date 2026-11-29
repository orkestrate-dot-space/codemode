// src/cache.ts — disk schema cache + structural outputSchema learner.
// ONLY key names & JSON types are persisted. Never raw values/secrets.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function cacheFilePath(): string {
  const override = process.env["ORKESTRATE_CODEMODE_CACHE"];
  if (override) return override;
  return join(homedir(), ".cache", "orkestrate", "codemode", "schemas.json");
}

export function configHash(rawConfig: unknown): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(rawConfig ?? null));
  return h.digest("hex").slice(0, 16);
}

/** Hash a raw (unexpanded) server config for disk schema-cache keys. SHA-256. */
export function hashServerConfig(rawConfig: unknown): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(rawConfig ?? null));
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// Structural types
// ---------------------------------------------------------------------------

export type StructuralType =
  | { t: "string" }
  | { t: "number" }
  | { t: "boolean" }
  | { t: "null" }
  | { t: "unknown" }
  | { t: "array"; items: StructuralType }
  | { t: "record"; values: StructuralType }
  | { t: "object"; keys: Record<string, { type: StructuralType; optional: boolean }> };

const MAX_DEPTH = 5;
const MAX_KEYS = 24;

export function inferStructuralType(value: unknown, depth = 0): StructuralType {
  if (value === null) return { t: "null" };
  const k = typeof value;
  if (k === "string") return { t: "string" };
  if (k === "number") return { t: "number" };
  if (k === "boolean") return { t: "boolean" };
  if (k === "undefined") return { t: "unknown" };
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return { t: "array", items: { t: "unknown" } };
    let items: StructuralType = { t: "unknown" };
    for (const el of value.slice(0, 8)) items = mergeStructuralTypes(items, inferStructuralType(el, depth + 1));
    return { t: "array", items };
  }
  if (k === "object") {
    if (depth >= MAX_DEPTH) return { t: "unknown" };
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > MAX_KEYS) {
      // Dynamic dict: collapse to Record<string, T>.
      let v: StructuralType = { t: "unknown" };
      for (const [, val] of entries.slice(0, 8)) v = mergeStructuralTypes(v, inferStructuralType(val, depth + 1));
      return { t: "record", values: v };
    }
    const keys: Record<string, { type: StructuralType; optional: boolean }> = {};
    for (const [key, val] of entries) keys[key] = { type: inferStructuralType(val, depth + 1), optional: false };
    return { t: "object", keys };
  }
  return { t: "unknown" };
}

function typeKey(t: StructuralType): string {
  if (t.t === "object") return `obj(${Object.keys(t.keys).sort().join(",")})`;
  if (t.t === "array") return `arr<${typeKey(t.items)}>`;
  if (t.t === "record") return `rec<${typeKey(t.values)}>`;
  return t.t;
}

export function mergeStructuralTypes(a: StructuralType, b: StructuralType): StructuralType {
  if (a.t === "unknown") return b;
  if (b.t === "unknown") return a;
  if (a.t === "null") {
    // null + X => keep X (nullability handled by optional flag at object level).
    return b;
  }
  if (b.t === "null") return a;
  if (a.t !== b.t) {
    // number vs string etc: widen conservatively to unknown? Keep first for stability.
    // Prefer deterministic widening: if both primitives differ -> unknown.
    return { t: "unknown" };
  }
  if (a.t === "object" && b.t === "object") {
    const keys: Record<string, { type: StructuralType; optional: boolean }> = {};
    const all = new Set([...Object.keys(a.keys), ...Object.keys(b.keys)]);
    for (const k of all) {
      const ka = a.keys[k];
      const kb = b.keys[k];
      if (ka && kb) keys[k] = { type: mergeStructuralTypes(ka.type, kb.type), optional: ka.optional || kb.optional };
      else if (ka) keys[k] = { type: ka.type, optional: true };
      else keys[k] = { type: kb!.type, optional: true };
    }
    if (Object.keys(keys).length > MAX_KEYS) {
      let v: StructuralType = { t: "unknown" };
      for (const e of Object.values(keys)) v = mergeStructuralTypes(v, e.type);
      return { t: "record", values: v };
    }
    return { t: "object", keys };
  }
  if (a.t === "array" && b.t === "array") return { t: "array", items: mergeStructuralTypes(a.items, b.items) };
  if (a.t === "record" && b.t === "record") return { t: "record", values: mergeStructuralTypes(a.values, b.values) };
  return a;
}

export function structuralTypeFromJsonSchema(schema: unknown): StructuralType | null {
  if (!schema || typeof schema !== "object") return null;
  const s = schema as Record<string, unknown>;
  const type = s["type"];
  if (type === "string") return { t: "string" };
  if (type === "number" || type === "integer") return { t: "number" };
  if (type === "boolean") return { t: "boolean" };
  if (type === "null") return { t: "null" };
  if (type === "array") {
    const items = s["items"] ? structuralTypeFromJsonSchema(s["items"]) : null;
    return { t: "array", items: items ?? { t: "unknown" } };
  }
  if (type === "object") {
    const props = (s["properties"] ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(s["required"]) ? (s["required"] as string[]) : []);
    const keys: Record<string, { type: StructuralType; optional: boolean }> = {};
    for (const [k, v] of Object.entries(props).slice(0, MAX_KEYS)) {
      keys[k] = { type: structuralTypeFromJsonSchema(v) ?? { t: "unknown" }, optional: !required.has(k) };
    }
    return { t: "object", keys };
  }
  // anyOf/oneOf: merge branches.
  for (const comb of ["anyOf", "oneOf"]) {
    const branches = s[comb];
    if (Array.isArray(branches)) {
      let acc: StructuralType = { t: "unknown" };
      for (const br of branches) {
        const t = structuralTypeFromJsonSchema(br);
        if (t) acc = mergeStructuralTypes(acc, t);
      }
      return acc;
    }
  }
  return null;
}

export function renderStructuralTypeToTs(t: StructuralType): string {
  switch (t.t) {
    case "string": return "string";
    case "number": return "number";
    case "boolean": return "boolean";
    case "null": return "null";
    case "unknown": return "unknown";
    case "array": return `${renderStructuralTypeToTs(t.items)}[]`;
    case "record": return `Record<string, ${renderStructuralTypeToTs(t.values)}>`;
    case "object": {
      const entries = Object.entries(t.keys);
      if (entries.length === 0) return "Record<string, unknown>";
      const parts = entries.map(([k, v]) => {
        const safe = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
        return `${safe}${v.optional ? "?" : ""}: ${renderStructuralTypeToTs(v.type)}`;
      });
      return `{ ${parts.join("; ")} }`;
    }
  }
}

// ---------------------------------------------------------------------------
// Disk cache
// ---------------------------------------------------------------------------

type CacheFile = {
  version: 1;
  tools: Record<string, { hash: string; observed?: StructuralType; hits: number }>;
  servers?: Record<string, { configHash: string; updatedAt: number; tools: Array<Record<string, unknown>> }>;
};

export class SchemaCache {
  private file: string;
  private data: CacheFile = { version: 1, tools: {} };
  private fileSig: string | null = null;

  constructor(file?: string) {
    this.file = file ?? cacheFilePath();
    this.load();
  }

  get path(): string {
    return this.file;
  }

  private sigOf(): string | null {
    try {
      const st = statSync(this.file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  private maybeReload(): void {
    try {
      const sig = this.sigOf();
      if (sig === this.fileSig) return;
      if (sig === null && this.fileSig === null) return;
      // External change (or deletion): re-read from disk.
      if (!existsSync(this.file)) {
        // File deleted externally: keep in-memory data but update sig.
        this.fileSig = null;
        return;
      }
      const raw = readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw) as CacheFile;
      if (parsed && parsed.version === 1 && parsed.tools) {
        this.data = { ...parsed, servers: parsed.servers ?? {} };
      }
      this.fileSig = this.sigOf();
    } catch { /* ignore corrupt cache */ }
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) {
        this.fileSig = null;
        return;
      }
      const raw = readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw) as CacheFile;
      if (parsed && parsed.version === 1 && parsed.tools) {
        this.data = { ...parsed, servers: parsed.servers ?? {} };
      }
      this.fileSig = this.sigOf();
    } catch { /* ignore corrupt cache */ }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      writeFileSync(tmp, JSON.stringify(this.data), "utf8");
      // Atomic rename.
      renameSync(tmp, this.file);
      this.fileSig = this.sigOf();
    } catch { /* cache is best-effort */ }
  }

  key(server: string, tool: string): string {
    return `${server}::${tool}`;
  }

  recordObservedOutput(server: string, tool: string, rawConfig: unknown, value: unknown): void {
    this.maybeReload();
    const k = this.key(server, tool);
    const hash = configHash(rawConfig ?? null);
    const inferred = inferStructuralType(value);
    const prev = this.data.tools[k];
    const merged = prev?.observed ? mergeStructuralTypes(prev.observed, inferred) : inferred;
    this.data.tools[k] = { hash, observed: merged, hits: (prev?.hits ?? 0) + 1 };
    this.save();
  }

  getObserved(server: string, tool: string): StructuralType | null {
    this.maybeReload();
    return this.data.tools[this.key(server, tool)]?.observed ?? null;
  }

  getHits(server: string, tool: string): number {
    this.maybeReload();
    return this.data.tools[this.key(server, tool)]?.hits ?? 0;
  }

  /** Disk schema cache: fetch tools for a server when configHash matches. */
  getServerTools(server: string, configHash: string): Array<Record<string, unknown>> | null {
    this.maybeReload();
    const entry = this.data.servers?.[server];
    if (!entry) return null;
    if (entry.configHash !== configHash) return null;
    if (!Array.isArray(entry.tools)) return null;
    // Return a deep copy to avoid caller mutation corrupting the cache.
    try {
      return JSON.parse(JSON.stringify(entry.tools)) as Array<Record<string, unknown>>;
    } catch {
      return null;
    }
  }

  /** Disk schema cache: persist tools for a server alongside observed types. */
  setServerTools(server: string, configHash: string, tools: Array<Record<string, unknown>>): void {
    this.maybeReload();
    try {
      const copy = JSON.parse(JSON.stringify(tools ?? [])) as Array<Record<string, unknown>>;
      this.data.servers ??= {};
      this.data.servers[server] = { configHash, updatedAt: Date.now(), tools: copy };
      // save() re-checks mtime; avoid double reload clobber by writing directly.
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        const tmp = this.file + ".tmp";
        writeFileSync(tmp, JSON.stringify(this.data), "utf8");
        renameSync(tmp, this.file);
        this.fileSig = this.sigOf();
      } catch { /* best-effort */ }
    } catch { /* cache is best-effort */ }
  }

  /** Remove all cached state for a server (no tombstones). */
  deleteServerTools(server: string): void {
    this.maybeReload();
    try {
      delete this.data.servers?.[server];
      // Also drop observed tool entries for this server.
      for (const k of Object.keys(this.data.tools)) {
        if (k === server || k.startsWith(`${server}::`)) delete this.data.tools[k];
      }
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      writeFileSync(tmp, JSON.stringify(this.data), "utf8");
      renameSync(tmp, this.file);
      this.fileSig = this.sigOf();
    } catch { /* best-effort */ }
  }
}

// Helper used by client.ts: records with a stable in-memory cache instance.
let defaultCache: SchemaCache | null = null;
export function getDefaultCache(): SchemaCache {
  if (!defaultCache) defaultCache = new SchemaCache();
  return defaultCache;
}
export function resetDefaultCache(file?: string): SchemaCache {
  defaultCache = new SchemaCache(file);
  return defaultCache;
}
export function observedTypeKey(t: StructuralType): string {
  return typeKey(t);
}
