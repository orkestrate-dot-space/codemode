// src/sdk.ts — frozen public plugin authoring surface.
//
// This module is the ONLY API third-party plugins may import. It contains
// zero runtime imports (types + a tiny definePlugin helper) so the surface
// stays stable across core refactors. Re-exported from src/index.ts.
//
// Worker invariant: nothing here touches secrets, env, or the filesystem.
export type SeamId =
  | "ExecutionEngine"
  | "Connector"
  | "PolicyHook"
  | "Search"
  | "CompilerPass";

/** Static descriptor every plugin must provide. */
export interface PluginMeta {
  /** Unique plugin id, e.g. "my-org.my-plugin". */
  id: string;
  /** Semver version of the plugin. */
  version: string;
  /** Kernel seams this plugin contributes to. */
  seams: SeamId[];
  /** Optional ids of plugins that must load first. */
  requires?: string[];
  /** Optional JSON-schema-ish descriptor for the plugin's config. */
  configSchema?: unknown;
}

/** Revert a registration / release resources. Idempotent. */
export type Disposer = () => void;

/** Tool-call identity forwarded from the sandbox worker. */
export interface CallMeta {
  /** Stable per-execute id (daemon exec slot). */
  runId: string;
  /** Worker-side host-call id. */
  callId: string;
  /** Dedup key: `<runId>:<callId>`, stable across suspend/resume. */
  key: string;
  server: string;
  tool: string;
  args: unknown;
  sessionId?: string | null;
  cwd?: string;
  /** True when the tool is annotated read-only. */
  readOnly?: boolean;
  /** True when the worker marked the call safe to run twice. */
  idempotent?: boolean;
}

export type Decision = "allow" | "deny" | "ask";

/** A policy answer for one tool call. */
export interface Verdict {
  decision: Decision;
  reason?: string;
  /** Redacted args to execute with instead of the originals. */
  redactedArgs?: unknown;
}

/** What an ExecutionEngine.execute() resolves with. */
export interface EngineResult {
  value: unknown;
  logs?: string[];
  checkpoint?: string;
  trace?: Array<{
    server: string;
    tool: string;
    ms: number;
    replayed: boolean;
  }>;
  parallelizedCount?: number;
  replayedCount?: number;
}

/** Compile one script against a tool catalog. */
export interface CompilerPass {
  readonly id: string;
  compile(code: string, catalog: unknown): {
    code: string;
    referencedServers: string[];
    parallelizedCount: number;
  };
}

/** Executes user code with host-provided tool globals. */
export interface ExecutionEngine extends CompilerPass {
  execute(params: {
    code: string;
    timeoutMs?: number;
    checkpoint?: string;
    signal?: AbortSignal;
    sessionId?: string | null;
  }): Promise<EngineResult>;
  suspend?(checkpointId?: string): Promise<{ checkpoint: string }>;
  resume?(checkpoint: string): Promise<EngineResult>;
  dispose(): Promise<void> | void;
}

export type ConnectorLifecycle = "stateless" | "stateful";

/** Downstream MCP access behind lifecycle-aware connection management. */
export interface Connector {
  readonly id: string;
  lifecycle: ConnectorLifecycle | ((server: string) => ConnectorLifecycle);
  listTools(
    server?: string,
    opts?: { probe?: boolean; sessionId?: string | null },
  ): Promise<Record<string, Array<{ name: string; description?: string; inputSchema?: unknown }>>>;
  callTool(
    server: string,
    tool: string,
    args: unknown,
    opts?: { signal?: AbortSignal; raw?: boolean; timeoutMs?: number; sessionId?: string | null },
  ): Promise<unknown>;
  disposeServer?(server: string): Promise<void> | void;
}

/** Host-side policy hook: inspect/veto tool calls and results. */
export interface PolicyHook {
  readonly id: string;
  beforeCall?(
    meta: CallMeta,
  ): Promise<Verdict | void> | Verdict | void;
  afterCall?(
    meta: CallMeta,
    result: unknown,
  ): Promise<{ result?: unknown; verdict?: Verdict } | void> | { result?: unknown; verdict?: Verdict } | void;
}

/** Tool/catalog search provider (future seam; layout reserved in Phase 1). */
export interface SearchProvider {
  readonly id: string;
  search(query: string, opts?: { limit?: number }): Promise<Array<{ server: string; tool: string; score: number }>>;
}

/** Human (or automated) approver for `ask` verdicts. */
export interface Approver {
  requestApproval(meta: CallMeta): Promise<"allow" | "deny">;
}

/** The implementation bundle a plugin contributes per seam. */
export interface PluginImpl {
  engine?: ExecutionEngine;
  connector?: Connector;
  policyHook?: PolicyHook;
  search?: SearchProvider;
  compilerPass?: CompilerPass;
}

export interface Plugin {
  meta: PluginMeta;
  impl: PluginImpl;
}

/**
 * Define a plugin. Validates the meta shape and freezes the descriptor;
 * the kernel calls impl contributors per seam.
 */
export function definePlugin(meta: PluginMeta, impl: PluginImpl = {}): Plugin {
  if (!meta || typeof meta !== "object") throw new Error("definePlugin: meta must be an object");
  if (typeof meta.id !== "string" || !meta.id.trim()) throw new Error("definePlugin: meta.id must be a non-empty string");
  if (typeof meta.version !== "string" || !meta.version.trim()) {
    throw new Error("definePlugin: meta.version must be a non-empty string");
  }
  if (!Array.isArray(meta.seams) || meta.seams.length === 0) {
    throw new Error("definePlugin: meta.seams must be a non-empty array");
  }
  const known: SeamId[] = ["ExecutionEngine", "Connector", "PolicyHook", "Search", "CompilerPass"];
  for (const s of meta.seams) {
    if (!known.includes(s)) throw new Error(`definePlugin: unknown seam "${String(s)}"`);
  }
  return { meta: Object.freeze({ ...meta, seams: [...meta.seams] }), impl };
}
