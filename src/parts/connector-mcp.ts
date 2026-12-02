// src/parts/connector-mcp.ts — default `codemode.connector` provider.
//
// Standalone-ejectable: ZERO relative imports (only `@orkestrate/tenon`
// + `node:*`). The live McpPool resolves through the `codemode.host` slot
// inside `create(ctx)`; the optional factory arg stays for direct unit tests.
//
// Lifecycle: a server is "stateful" when its config sets isolation:
// "per-session" OR the downstream server advertised a session requirement
// (mcp-session-id binding). Stateful servers are never shared or replayed
// across sessions: calls always carry the caller's sessionId and checkpoint
// replay stays session-scoped.
import { fileURLToPath } from "node:url";
import { definePart } from "@orkestrate/tenon";
import type { PartDef, TenonContext } from "@orkestrate/tenon";

export const CONNECTOR_PART_ID = "connector.mcp" as const;
export const CONNECTOR_SLOT_ID = "codemode.connector" as const;

/** Real source path for this PartDef (strips loader cache-busters). */
function sourceFileOf(url: string): string {
  return fileURLToPath(url.split("?")[0]!);
}

// --- Inline contracts (no relative imports: ejected files stay runnable) ---

export type ToolDef = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
};

export type ConnectorLifecycle = "stateless" | "stateful";

export type ConnectorPool = {
  rawConfigOf(server: string): { isolation?: string } | null;
  isSessionBound(server: string): boolean;
  listTools(server?: string, opts?: { probe?: boolean; sessionId?: string | null }): Promise<Record<string, ToolDef[]>>;
  callTool(
    server: string,
    tool: string,
    args: unknown,
    opts?: { signal?: AbortSignal; raw?: boolean; timeoutMs?: number; sessionId?: string | null },
  ): Promise<unknown>;
  closeServer(server: string): Promise<void>;
};

export type LifecycleResolver = (server: string) => ConnectorLifecycle;

export interface ConnectorApi {
  readonly id: string;
  lifecycle: ConnectorLifecycle | LifecycleResolver;
  listTools(
    server?: string,
    opts?: { probe?: boolean; sessionId?: string | null },
  ): Promise<Record<string, ToolDef[]>>;
  callTool(
    server: string,
    tool: string,
    args: unknown,
    opts?: { signal?: AbortSignal; raw?: boolean; timeoutMs?: number; sessionId?: string | null },
  ): Promise<unknown>;
  disposeServer?(server: string): Promise<void> | void;
}

/** Structural check for the Connector contract. */
export function isConnectorApi(v: unknown): v is ConnectorApi {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c["id"] === "string" &&
    "lifecycle" in c &&
    typeof c["listTools"] === "function" &&
    typeof c["callTool"] === "function"
  );
}

/** Resolve the lifecycle for one server (function form of the contract). */
export function lifecycleOf(pool: ConnectorPool | null, server: string): ConnectorLifecycle {
  if (!pool) return "stateless";
  let raw: { isolation?: string } | null = null;
  try {
    raw = pool.rawConfigOf(server);
  } catch {
    raw = null;
  }
  if (raw?.isolation === "per-session") return "stateful";
  try {
    if (pool.isSessionBound(server)) return "stateful";
  } catch { /* ignore */ }
  return "stateless";
}

/** Host services mounted at `codemode.host` (best-effort: all optional here). */
export type ConnectorHostServices = {
  pool?: ConnectorPool | null;
};

function hostOf(ctx: TenonContext): ConnectorHostServices {
  try {
    return ctx.use<ConnectorHostServices>("codemode.host");
  } catch {
    return {};
  }
}

/** Build the default connector PartDef closing over the host's live McpPool. */
export function createConnectorPart(pool?: ConnectorPool | null): PartDef<ConnectorApi> {
  return definePart<ConnectorApi>({
    id: CONNECTOR_PART_ID,
    slot: CONNECTOR_SLOT_ID,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: sourceFileOf(import.meta.url),
    create: (ctx: TenonContext): ConnectorApi => {
      const host = hostOf(ctx);
      const live = pool ?? host.pool ?? null;
      const needPool = (): ConnectorPool => {
        if (!live) throw new Error("connector.mcp: no pool attached (daemon path required)");
        return live;
      };
      return {
        id: CONNECTOR_PART_ID,
        lifecycle: (server: string) => lifecycleOf(live, server),
        listTools: (server?: string, opts?: { probe?: boolean; sessionId?: string | null }) =>
          needPool().listTools(server, opts),
        callTool: (
          server: string,
          tool: string,
          args: unknown,
          opts: { signal?: AbortSignal; raw?: boolean; timeoutMs?: number; sessionId?: string | null } = {},
        ): Promise<unknown> =>
          // Stateful servers MUST carry the caller's sessionId so connections
          // are never shared across sessions; stateless servers pass it through
          // (the pool keys per-session conns only when isolation demands it).
          needPool().callTool(server, tool, args, opts),
        disposeServer: async (server: string): Promise<void> => {
          try {
            await needPool().closeServer(server);
          } catch { /* best-effort */ }
        },
      };
    },
  });
}

/** Default export: what eject emits and swap loads. */
export default createConnectorPart();
