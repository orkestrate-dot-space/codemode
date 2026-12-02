// src/parts/search-default.ts — default `codemode.search` provider.
//
// Real token/substring catalog scorer (not a stub): tokenizes the query,
// scores every server.tool by name, description, and input-schema field
// matches, and returns the ranked list. The upstream `execute` description
// consults this slot when mounted to order signatures by relevance.
import { definePart } from "@orkestrate/tenon";
import { fileURLToPath } from "node:url";

/** Real source path for this PartDef (strips loader cache-busters). */
function sourceFileOf(url: string): string {
  return fileURLToPath(url.split("?")[0]!);
}
import type { PartDef, TenonContext } from "@orkestrate/tenon";

export const SEARCH_PART_ID = "search.default" as const;
export const SEARCH_SLOT_ID = "codemode.search" as const;

export interface SearchHit {
  server: string;
  tool: string;
  score: number;
}

export interface SearchCatalog {
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
}

export interface SearchApi {
  readonly id: string;
  search(
    query: string,
    opts?: { limit?: number; catalog?: Record<string, SearchCatalog> | unknown },
  ): Promise<SearchHit[]>;
}

/** Structural check for the search contract. */
export function isSearchApi(v: unknown): v is SearchApi {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return typeof s["id"] === "string" && typeof s["search"] === "function";
}

function tokensOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function schemaFields(schema: unknown, depth = 0): string[] {
  if (!schema || typeof schema !== "object" || depth > 2) return [];
  const s = schema as Record<string, unknown>;
  const out: string[] = [];
  const props = s["properties"];
  if (props && typeof props === "object") {
    for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
      out.push(k.toLowerCase());
      out.push(...schemaFields(v, depth + 1));
    }
  }
  return out;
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

/**
 * Score one tool against query tokens. Exact name hits dominate, then
 * prefix/substring, then description/schema field matches, with a small
 * fuzzy allowance (edit distance 1-2) for typos.
 */
export function scoreTool(
  server: string,
  tool: { name: string; description?: string; inputSchema?: unknown },
  qtokens: string[],
): number {
  if (qtokens.length === 0) return 0;
  const name = tool.name.toLowerCase();
  const nameParts = name.split(/[^a-z0-9]+/);
  const desc = (tool.description ?? "").toLowerCase();
  const descTokens = new Set(tokensOf(tool.description ?? ""));
  const fields = new Set(schemaFields(tool.inputSchema));
  const serverTokens = new Set(server.toLowerCase().split(/[^a-z0-9]+/));
  let score = 0;
  for (const q of qtokens) {
    if (name === q) score += 10;
    else if (nameParts.includes(q)) score += 6;
    else if (name.startsWith(q)) score += 4;
    else if (name.includes(q)) score += 3;
    else if (serverTokens.has(q)) score += 2;
    else if (descTokens.has(q)) score += 2;
    else if (desc.includes(q)) score += 1;
    else if (fields.has(q)) score += 1;
    else {
      // Typo-tolerant fuzzy match on the tool name only (bounded cost).
      let best = Infinity;
      for (const part of nameParts) {
        if (Math.abs(part.length - q.length) > 2) continue;
        const d = editDist(q, part);
        if (d < best) best = d;
      }
      if (best <= 1) score += 2;
      else if (best === 2) score += 1;
    }
  }
  return score;
}

/** Rank a catalog for a query. Pure + synchronous core, async surface. */
export function rankCatalog(
  query: string,
  catalog: Record<string, SearchCatalog>,
  limit = 200,
): SearchHit[] {
  const qtokens = tokensOf(query);
  const hits: SearchHit[] = [];
  for (const [server, cat] of Object.entries(catalog)) {
    for (const tool of cat.tools) {
      const score = scoreTool(server, tool, qtokens);
      if (qtokens.length === 0 || score > 0) hits.push({ server, tool: tool.name, score });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
  return hits.slice(0, Math.max(0, limit));
}

/** Host services mounted at `codemode.host` (best-effort: unused here, but
 * resolving keeps ejected copies wired to the host slot like every part). */
export type SearchHostServices = {
  sandbox?: unknown;
  pool?: unknown;
  artifacts?: unknown;
  compileScript?: unknown;
};

function hostOf(ctx: TenonContext): SearchHostServices {
  try {
    return ctx.use<SearchHostServices>("codemode.host");
  } catch {
    return {};
  }
}

/** Build the default search PartDef (pure: no pool, no secrets). */
export function createSearchPart(): PartDef<SearchApi> {
  return definePart<SearchApi>({
    id: SEARCH_PART_ID,
    slot: SEARCH_SLOT_ID,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: sourceFileOf(import.meta.url),
    create: (ctx: TenonContext): SearchApi => {
      void hostOf(ctx);
      return {
        id: SEARCH_PART_ID,
        search: async (
          query: string,
          opts?: { limit?: number; catalog?: Record<string, SearchCatalog> | unknown },
        ): Promise<SearchHit[]> => {
          const catalog = (opts?.catalog ?? {}) as Record<string, SearchCatalog>;
          return rankCatalog(query ?? "", catalog, opts?.limit ?? 200);
        },
      };
    },
  });
}

/** Default export: what eject emits and swap loads. */
export default createSearchPart();
