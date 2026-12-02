// src/parts/engine-psychoscript.ts — default `codemode.engine` provider.
//
// Standalone-ejectable: ZERO relative imports (only `@orkestrate/tenon`
// + `node:*`). Host services (sandbox, compileScript) resolve through the
// `codemode.host` slot inside `create(ctx)`; the optional factory args stay
// for direct unit tests. Ejected copies run cleanly from any external
// directory: `codemode eject codemode.engine --out ./my-engine.ts`.
//
// Wraps the shared WorkerPoolSandbox + compileScript WITHOUT rewriting
// either: execution stays in the secret-free psychoscript Worker pool, and
// compilation keeps the AST pre-flight + read-only auto-parallelizer.
// Custom engines swap in via `codemode swap codemode.engine --with <file>`.
import { fileURLToPath } from "node:url";
import { definePart } from "@orkestrate/tenon";
import type { PartDef, TenonContext } from "@orkestrate/tenon";

export const ENGINE_PART_ID = "engine.psychoscript" as const;
export const ENGINE_SLOT_ID = "codemode.engine" as const;

/** Real source path for this PartDef (strips loader cache-busters). */
function sourceFileOf(url: string): string {
  return fileURLToPath(url.split("?")[0]!);
}

// --- Inline contracts (no relative imports: ejected files stay runnable) ---

/** Minimal tool-catalog shape the compiler reads. */
export type EngineCatalogMap = Record<string, { tools: Record<string, unknown>; probed?: boolean }>;

export type EngineCompileResult = {
  code: string;
  referencedServers: string[];
  parallelizedCount: number;
};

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
  /** True when the run was suspended mid-await (snapshot saved to checkpoint). */
  suspended?: boolean;
  /** Byte length of the saved snapshot (present when suspended). */
  snapshotBytes?: number;
}

export interface EngineApi {
  readonly id: string;
  compile(
    code: string,
    catalog: EngineCatalogMap,
  ): { code: string; referencedServers: string[]; parallelizedCount: number };
  execute(params: {
    code: string;
    timeoutMs?: number;
    checkpoint?: string;
    signal?: AbortSignal;
    suspendSignal?: AbortSignal;
    sessionId?: string | null;
  }): Promise<EngineResult>;
  dispose(): Promise<void> | void;
}

/** Structural check: does this value satisfy the engine contract? */
export function isEngineApi(v: unknown): v is EngineApi {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e["id"] === "string" &&
    typeof e["compile"] === "function" &&
    typeof e["execute"] === "function" &&
    typeof e["dispose"] === "function"
  );
}

/** Host services mounted at `codemode.host` (best-effort: all optional here). */
export type CodemodeHostServices = {
  sandbox?: {
    execute(params: {
      code: string;
      timeoutMs?: number;
      checkpoint?: string;
      signal?: AbortSignal;
      suspendSignal?: AbortSignal;
      sessionId?: string | null;
    }): Promise<EngineResult>;
  } | null;
  compileScript?: (code: string, catalog: EngineCatalogMap) => EngineCompileResult;
};

function hostOf(ctx: TenonContext): CodemodeHostServices {
  try {
    return ctx.use<CodemodeHostServices>("codemode.host");
  } catch {
    return {};
  }
}

export interface EnginePartOptions {
  /** Shared pool sandbox (daemon path). Absent => engine execute() refuses cleanly. */
  sandbox?: CodemodeHostServices["sandbox"];
  /** Compile implementation override (defaults to the host slot's compileScript). */
  compileScript?: CodemodeHostServices["compileScript"];
}

/**
 * Build the default engine PartDef. The sandbox + compileScript resolve from
 * the `codemode.host` slot at create() time (never via secrets/env), so
 * ejected copies stay runnable: they carry no relative imports.
 */
export function createEnginePart(opts: EnginePartOptions = {}): PartDef<EngineApi> {
  return definePart<EngineApi>({
    id: ENGINE_PART_ID,
    slot: ENGINE_SLOT_ID,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: sourceFileOf(import.meta.url),
    create: (ctx: TenonContext): EngineApi => {
      const host = hostOf(ctx);
      const sandbox = opts.sandbox ?? host.sandbox ?? null;
      const compileScript = opts.compileScript ?? host.compileScript ?? null;
      return {
        id: ENGINE_PART_ID,
        compile: (code: string, catalog: EngineCatalogMap) =>
          compileScript
            ? compileScript(code, catalog)
            : { code, referencedServers: [], parallelizedCount: 0 },
        execute: (params: {
          code: string;
          timeoutMs?: number;
          checkpoint?: string;
          signal?: AbortSignal;
          suspendSignal?: AbortSignal;
          sessionId?: string | null;
        }): Promise<EngineResult> => {
          if (!sandbox) throw new Error("engine.psychoscript: no sandbox attached (daemon path required)");
          return sandbox.execute(params) as Promise<EngineResult>;
        },
        dispose: (): Promise<void> => Promise.resolve(),
      };
    },
  });
}

/** Default export: what eject emits and swap loads. */
export default createEnginePart();
