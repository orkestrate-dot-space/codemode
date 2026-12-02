// src/parts/compiler-default.ts — default `codemode.compiler` provider.
//
// Standalone-ejectable: ZERO relative imports (only `@orkestrate/tenon`
// + `node:*`). The real compileScript resolves through the `codemode.host`
// slot inside `create(ctx)`; ejected copies run cleanly from any external
// directory. Without a host compileScript the provider is a pure
// pass-through (still contract-valid; the daemon always mounts the host).
//
// With the host mounted this is the AST pre-flight validation + conservative
// read-only auto-parallelizer: unknown servers/tools, missing required
// fields, and primitive type mismatches fail fast with did-you-mean
// suggestions.
import { definePart } from "@orkestrate/tenon";
import type { PartDef, TenonContext } from "@orkestrate/tenon";
import { fileURLToPath } from "node:url";

export const COMPILER_PART_ID = "compiler.default" as const;
export const COMPILER_SLOT_ID = "codemode.compiler" as const;

/** Real source path for this PartDef (strips loader cache-busters). */
function sourceFileOf(url: string): string {
  return fileURLToPath(url.split("?")[0]!);
}

// --- Inline contracts (no relative imports: ejected files stay runnable) ---

/** Minimal tool-catalog shape the compiler reads. */
export type CompilerCatalogMap = Record<string, { tools: Record<string, unknown>; probed?: boolean }>;

export type CompileResult = {
  code: string;
  referencedServers: string[];
  parallelizedCount: number;
};

export interface CompilerApi {
  readonly id: string;
  compile(code: string, catalog: CompilerCatalogMap): CompileResult;
}

/** Structural check for the compiler contract. */
export function isCompilerApi(v: unknown): v is CompilerApi {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return typeof c["id"] === "string" && typeof c["compile"] === "function";
}

/** Host services mounted at `codemode.host` (best-effort: all optional here). */
export type CompilerHostServices = {
  compileScript?: (code: string, catalog: CompilerCatalogMap) => CompileResult;
};

function hostOf(ctx: TenonContext): CompilerHostServices {
  try {
    return ctx.use<CompilerHostServices>("codemode.host");
  } catch {
    return {};
  }
}

/** Build the default compiler PartDef (pure: no pool, no secrets). */
export function createCompilerPart(): PartDef<CompilerApi> {
  return definePart<CompilerApi>({
    id: COMPILER_PART_ID,
    slot: COMPILER_SLOT_ID,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: sourceFileOf(import.meta.url),
    create: (ctx: TenonContext): CompilerApi => {
      const host = hostOf(ctx);
      const compileScript = host.compileScript ?? null;
      return {
        id: COMPILER_PART_ID,
        compile: (code: string, catalog: CompilerCatalogMap): CompileResult =>
          compileScript
            ? compileScript(code, catalog)
            : { code, referencedServers: [], parallelizedCount: 0 },
      };
    },
  });
}

/** Default export: what eject emits and swap loads. */
export default createCompilerPart();
