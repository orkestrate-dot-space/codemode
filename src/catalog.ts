// src/catalog.ts — TS signature rendering, token-budgeted catalog,
// token estimates, fuzzy suggestions.
import { renderStructuralTypeToTs, type StructuralType } from "./cache.ts";
import type { TenonRuntime } from "@orkestrate/tenon";

export type ToolCatalogEntry = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  observedOutput?: StructuralType | null;
  readOnlyHint?: boolean;
};

export type ServerCatalog = {
  tools: ToolCatalogEntry[];
  probed?: boolean;
};

export function jsonSchemaToTs(schema: unknown, name = "args"): string {
  if (!schema || typeof schema !== "object") return `${name}: unknown`;
  const s = schema as Record<string, unknown>;
  const t = s["type"];
  if (t === "object" || (!t && (s["properties"] || s["required"]))) {
    const props = (s["properties"] ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(s["required"]) ? (s["required"] as string[]) : []);
    const keys = Object.keys(props);
    if (keys.length === 0) return `${name}: Record<string, unknown>`;
    const parts = keys.map((k) => {
      const safe = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${safe}${required.has(k) ? "" : "?"}: ${schemaNodeToTs(props[k])}`;
    });
    return `${name}: { ${parts.join("; ")} }`;
  }
  return `${name}: ${schemaNodeToTs(schema)}`;
}

function schemaNodeToTs(schema: unknown): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, unknown>;
  const t = s["type"];
  if (Array.isArray(t)) return t.map((x) => schemaNodeToTs({ ...s, type: x })).join(" | ");
  if (t === "string") {
    if (Array.isArray(s["enum"])) return (s["enum"] as unknown[]).map((e) => JSON.stringify(e)).join(" | ");
    return "string";
  }
  if (t === "number" || t === "integer") return "number";
  if (t === "boolean") return "boolean";
  if (t === "null") return "null";
  if (t === "array") {
    const items = s["items"] ? schemaNodeToTs(s["items"]) : "unknown";
    return `${items}[]`;
  }
  if (t === "object" || s["properties"]) {
    const props = (s["properties"] ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(s["required"]) ? (s["required"] as string[]) : []);
    const keys = Object.keys(props);
    if (keys.length === 0) {
      if (s["additionalProperties"] && typeof s["additionalProperties"] === "object") {
        return `Record<string, ${schemaNodeToTs(s["additionalProperties"])}>`;
      }
      return "Record<string, unknown>";
    }
    const parts = keys.map((k) => {
      const safe = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${safe}${required.has(k) ? "" : "?"}: ${schemaNodeToTs(props[k])}`;
    });
    return `{ ${parts.join("; ")} }`;
  }
  for (const comb of ["anyOf", "oneOf"]) {
    const branches = s[comb];
    if (Array.isArray(branches)) return (branches as unknown[]).map(schemaNodeToTs).join(" | ");
  }
  return "unknown";
}

export function toolSignature(server: string, tool: ToolCatalogEntry): string {
  const args = jsonSchemaToTs(tool.inputSchema ?? { type: "object" }, "args").replace(/^args: /, "");
  let ret = "unknown";
  if (tool.observedOutput) ret = renderStructuralTypeToTs(tool.observedOutput);
  else if (tool.outputSchema) {
    // Render declared output schema compactly.
    const rendered = schemaNodeToTs(tool.outputSchema);
    ret = rendered;
  }
  const ro = tool.readOnlyHint ? " [readonly]" : "";
  return `mcp.${server}.${tool.name}(${args}): Promise<${ret}>${ro}`;
}

/** ~4 chars per token heuristic. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Search provider shape consulted by describe() when mounted. */
export type SearchProviderLike = {
  id?: string;
  search?: (query: string, opts?: { limit?: number; catalog?: unknown }) => Promise<Array<{ server: string; tool: string; score: number }>>;
  rankCatalog?: (query: string, opts?: { limit?: number; catalog?: unknown }) => Promise<Array<{ server: string; tool: string; score: number }>>;
};

/** Reorder servers/tools using the mounted `codemode.search` slot (fail-open). */
export async function rankCatalogWithRuntime(
  servers: Record<string, ServerCatalog>,
  runtime: TenonRuntime | null | undefined,
  query = "",
): Promise<Record<string, ServerCatalog>> {
  if (!runtime) return servers;
  let search: unknown = null;
  try {
    search = runtime.use("codemode.search");
  } catch {
    return servers;
  }
  return rankWithSearch(servers, search as SearchProviderLike | null, query);
}

/** Reorder servers/tools using a mounted Search provider (best-effort, fail-open). */
export async function rankWithSearch(
  servers: Record<string, ServerCatalog>,
  search: SearchProviderLike | null | undefined,
  query = "",
): Promise<Record<string, ServerCatalog>> {
  if (!search || typeof search !== "object") return servers;
  const fn = search.search ?? search.rankCatalog;
  if (typeof fn !== "function") return servers;
  try {
    const ranked = await (fn as (q: string, o: unknown) => Promise<Array<{ server: string; tool: string; score: number }>>)(query, { limit: 200, catalog: servers });
    if (!Array.isArray(ranked) || ranked.length === 0) return servers;
    const scoreOf = new Map(ranked.map((r) => [`${r.server}.${r.tool}`, r.score]));
    const out: Record<string, ServerCatalog> = {};
    for (const [srv, cat] of Object.entries(servers)) {
      const tools = [...cat.tools].sort((a, b) => {
        const sa = scoreOf.get(`${srv}.${a.name}`) ?? -1;
        const sb = scoreOf.get(`${srv}.${b.name}`) ?? -1;
        return sb - sa;
      });
      out[srv] = { ...cat, tools };
    }
    // Servers with top hits first.
    const serverScore = (srv: string): number => {
      let best = -1;
      for (const t of out[srv]!.tools) best = Math.max(best, scoreOf.get(`${srv}.${t.name}`) ?? -1);
      return best;
    };
    const ordered = Object.entries(out).sort((a, b) => serverScore(b[0]) - serverScore(a[0]));
    return Object.fromEntries(ordered);
  } catch {
    return servers;
  }
}

export function compareTokens(rawCatalogText: string, codemodeCatalogText: string): {
  raw: number;
  codemode: number;
  saved: number;
  ratio: number;
} {
  const raw = estimateTokens(rawCatalogText);
  const codemode = estimateTokens(codemodeCatalogText);
  return { raw, codemode, saved: Math.max(0, raw - codemode), ratio: raw === 0 ? 1 : codemode / raw };
}

export function buildExecuteDescription(
  servers: Record<string, ServerCatalog>,
  opts: { maxChars?: number } = {},
): string {
  const maxChars = opts.maxChars ?? 2400;
  const header = [
    "execute(code) runs JS inside a secure sandbox with `mcp` available.",
    "Usage: mcp.<server>.<tool>(args) | mcp.call(server, tool, args) | mcp.raw(server, tool, args) (unwrapped=false) | mcp.query(rows, {where, select, groupBy, sum, count, sortBy, limit}) (host-native aggregation) | mcp.list() | mcp.schema(server, tool?) | mcp.attach(base64, mimeType).",
    "Args are plain JSON. Returns are auto-unwrapped JSON (binary -> { $artifact } handles).",
  ].join(" ");
  const names = Object.keys(servers);
  if (names.length === 0) return `${header} No MCP servers configured.`;
  // Full compact signatures first; degrade gracefully.
  const sigLines: string[] = [];
  for (const [srv, cat] of Object.entries(servers)) {
    if (cat.probed === false) {
      sigLines.push(`- ${srv} (lazy — call mcp.schema("${srv}") or call directly)`);
      continue;
    }
    for (const tool of cat.tools) sigLines.push(`- ${toolSignature(srv, tool)}`);
  }
  let body = sigLines.join("\n");
  if (header.length + 1 + body.length <= maxChars) return `${header}\n${body}`;
  // Degrade: tool-name lists per server.
  const listed = names.map((srv) => `- ${srv}: ${servers[srv]!.tools.map((t) => t.name).join(", ")}`).join("\n");
  if (header.length + 1 + listed.length <= maxChars) return `${header}\n${listed}`;
  // Degrade further: server summaries + counts.
  const total = names.reduce((n, s) => n + servers[s]!.tools.length, 0);
  const summary = names.map((srv) => `${srv} (${servers[srv]!.tools.length})`).join(", ");
  return `${header}\nServers (${names.length}, ${total} tools): ${summary}`.slice(0, maxChars);
}

// ---------------------------------------------------------------------------
// Fuzzy suggestions
// ---------------------------------------------------------------------------

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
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

export function suggestMatches(target: string, candidates: string[], limit = 3): string[] {
  const scored = candidates.map((c) => ({ c, d: levenshtein(target.toLowerCase(), c.toLowerCase()) }));
  scored.sort((x, y) => x.d - y.d || x.c.localeCompare(y.c));
  return scored.slice(0, limit).map((s) => s.c);
}
