// src/tenon.ts — codemode on Tenon: slots, default parts, runtime factory.
//
// Six internal slots (plus clean helpers for daemon/sandbox/mcp/compiler/
// catalog/CLI). Default providers live under src/parts/ as real, editable,
// runnable TypeScript — `codemode eject <slot>` emits their source, and
// `codemode swap` hot-swaps them with concurrent drain + rollback.
//
// Layering (later wins for `use()`):
//   1. builtins (src/parts/*)
//   2. user parts (~/.config/orkestrate/codemode/parts/*.ts, lockfile-gated)
//   3. trusted repo overlay (<cwd>/.codemode/parts/*.ts, trust-gated)
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  definePart,
  defineSlot,
  disabledPartIds as tenonDisabledPartIds,
  loadLayers as tenonLoadLayers,
  loadPartFile as tenonLoadPartFile,
  loadPartsDir as tenonLoadPartsDir,
  loadRepoParts as tenonLoadRepoParts,
  requireMechanic,
  sha256Hex,
  TenonError,
  TenonRuntime,
} from "@orkestrate/tenon";
import type { AppDef, PartDef, TenonContext } from "@orkestrate/tenon";
import { ArtifactStore } from "./artifacts.ts";
import type { McpPool } from "./client.ts";
import { VERSION } from "./cli.ts";
import { compileScript } from "./compiler.ts";
import { isProjectTrusted } from "./config.ts";
import { globalDir, pluginsLockPath } from "./kernel/paths.ts";
import type { WorkerPoolSandbox } from "./sandbox.ts";
import type { Approver, PolicyHook } from "./sdk.ts";
import { createArtifactsPart, isArtifactsApi, type ArtifactsApi } from "./parts/artifacts-default.ts";
import { createCompilerPart, isCompilerApi, type CompilerApi } from "./parts/compiler-default.ts";
import { createConnectorPart, isConnectorApi, type ConnectorApi } from "./parts/connector-mcp.ts";
import { createEnginePart, isEngineApi, type EngineApi } from "./parts/engine-psychoscript.ts";
import { createPolicyPart, isPolicyApi, type PolicyEngine } from "./parts/policy-default.ts";
import { createSearchPart, isSearchApi, type SearchApi } from "./parts/search-default.ts";

export { requireMechanic, TenonError, TenonRuntime };
export type { AppDef, PartDef, TenonContext };

// ---------------------------------------------------------------------------
// Slots
// ---------------------------------------------------------------------------

export const ENGINE_SLOT = "codemode.engine" as const;
export const CONNECTOR_SLOT = "codemode.connector" as const;
export const POLICY_SLOT = "codemode.policy" as const;
export const COMPILER_SLOT = "codemode.compiler" as const;
export const SEARCH_SLOT = "codemode.search" as const;
export const ARTIFACTS_SLOT = "codemode.artifacts" as const;

// ---------------------------------------------------------------------------
// Host slot: internal services the standalone parts resolve via ctx.use().
// Mounted FIRST so every user-ejectable part can depend on it. Ejected part
// files carry no relative imports: they reach the pool/sandbox/artifacts/
// compileScript exclusively through this slot.
// ---------------------------------------------------------------------------

export const HOST_SLOT = "codemode.host" as const;

export interface CodemodeHostApi {
  readonly pool: McpPool;
  readonly sandbox: WorkerPoolSandbox | null;
  readonly artifacts: ArtifactStore;
  readonly compileScript: typeof compileScript;
}

function isHostApi(v: unknown): v is CodemodeHostApi {
  if (!v || typeof v !== "object") return false;
  const h = v as Record<string, unknown>;
  return (
    typeof h["pool"] === "object" &&
    h["pool"] !== null &&
    typeof h["artifacts"] === "object" &&
    h["artifacts"] !== null &&
    typeof h["compileScript"] === "function"
  );
}

export const hostSlot = defineSlot<CodemodeHostApi>({
  id: HOST_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(HOST_SLOT, api, isHostApi),
});

function createHostPart(api: CodemodeHostApi): PartDef<CodemodeHostApi> {
  return definePart<CodemodeHostApi>({
    id: "host.default",
    slot: HOST_SLOT,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: fileURLToPath(import.meta.url),
    create: (): CodemodeHostApi => api,
  });
}

/** The live host services for a runtime (null when the host slot is absent). */
export function hostOf(rt: TenonRuntime | null | undefined): CodemodeHostApi | null {
  return tryUse(rt, HOST_SLOT, isHostApi);
}

function must<T>(slot: string, v: unknown, check: (v: unknown) => v is T): asserts v is T {
  if (!check(v)) throw new TenonError("E_API", `slot ${slot}: provider failed contract verification`);
}

export const engineSlot = defineSlot<EngineApi>({
  id: ENGINE_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(ENGINE_SLOT, api, isEngineApi),
});
export const connectorSlot = defineSlot<ConnectorApi>({
  id: CONNECTOR_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(CONNECTOR_SLOT, api, isConnectorApi),
});
export const policySlot = defineSlot<PolicyEngine>({
  id: POLICY_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(POLICY_SLOT, api, isPolicyApi),
});
export const compilerSlot = defineSlot<CompilerApi>({
  id: COMPILER_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(COMPILER_SLOT, api, isCompilerApi),
});
export const searchSlot = defineSlot<SearchApi>({
  id: SEARCH_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(SEARCH_SLOT, api, isSearchApi),
});
export const artifactsSlot = defineSlot<ArtifactsApi>({
  id: ARTIFACTS_SLOT,
  version: "1.0.0",
  kind: "internal",
  verify: (api) => must(ARTIFACTS_SLOT, api, isArtifactsApi),
});

// ---------------------------------------------------------------------------
// App + runtime factory
// ---------------------------------------------------------------------------

export interface CodemodeRuntimeOptions {
  pool: McpPool;
  /** Shared worker sandbox (daemon path). Absent => engine execute() refuses. */
  sandbox?: WorkerPoolSandbox;
  artifacts?: ArtifactStore;
  /** Extra policy hooks / approver for the default policy part. */
  hooks?: PolicyHook[];
  approver?: Approver | null;
  /** Additional PartDefs mounted after builtins (tests, embeddings). */
  extraParts?: PartDef[];
  /** Skip filesystem layers (tests). Default loads them. */
  layers?: boolean;
  cwd?: string;
}

/** Build (but do not boot) the codemode Tenon app for these dependencies. */
export function buildCodemodeApp(opts: CodemodeRuntimeOptions): AppDef {
  const artifacts = opts.artifacts ?? new ArtifactStore();
  return defineAppShim({
    name: "codemode",
    version: VERSION,
    slots: [hostSlot, engineSlot, connectorSlot, policySlot, compilerSlot, searchSlot, artifactsSlot],
    parts: [
      createHostPart({
        pool: opts.pool,
        sandbox: opts.sandbox ?? null,
        artifacts,
        compileScript,
      }),
      createEnginePart({ sandbox: opts.sandbox }),
      createConnectorPart(opts.pool),
      createPolicyPart({ hooks: opts.hooks, approver: opts.approver ?? null }),
      createCompilerPart(),
      createSearchPart(),
      createArtifactsPart(artifacts),
      ...(opts.extraParts ?? []),
    ],
  });
}

function defineAppShim(app: AppDef): AppDef {
  return app;
}

/**
 * Boot a TenonRuntime with codemode's default parts. Filesystem layers
 * (user parts + trusted repo overlay) load after boot unless disabled;
 * failures are recorded as diagnostics — a bad part file never breaks boot.
 */
export async function createCodemodeRuntime(opts: CodemodeRuntimeOptions): Promise<TenonRuntime> {
  const rt = new TenonRuntime(buildCodemodeApp(opts));
  await rt.boot();
  if (opts.layers !== false) {
    await loadCodemodeLayers(rt, { cwd: opts.cwd ?? process.cwd() });
  }
  return rt;
}

/** Best-effort layer load: user parts first, then the repo overlay. */
export async function loadCodemodeLayers(
  rt: TenonRuntime,
  opts: { cwd?: string } = {},
): Promise<{ loaded: string[]; diagnostics: Array<{ partId?: string; message: string }> }> {
  const cwd = opts.cwd ?? process.cwd();
  const { loaded, diagnostics } = await tenonLoadLayers(rt, "codemode", {
    cwd,
    userDir: userPartsDir(),
    repoDir: repoPartsDir(cwd),
    lockOpts: { lockPath: pluginsLockPath() },
    isTrusted: isProjectTrusted,
  });
  // tenonLoadLayers already records these in rt.diagnostics; map to the
  // legacy codemode shape for the return value.
  return { loaded, diagnostics: diagnostics.map((d) => ({ partId: d.partId, message: d.message })) };
}

// ---------------------------------------------------------------------------
// Filesystem layers
// ---------------------------------------------------------------------------

/** User part files: ~/.config/orkestrate/codemode/parts/*.ts */
export function userPartsDir(): string {
  return join(globalDir(), "parts");
}

/** Trusted repo overlay: <cwd>/.codemode/parts/*.ts */
export function repoPartsDir(cwd = process.cwd()): string {
  return join(cwd, ".codemode", "parts");
}

/** Disabled part ids from the plugin lockfile (plugin disable). */
export function disabledPartIds(): Set<string> {
  return tenonDisabledPartIds("codemode", { lockPath: pluginsLockPath() });
}

/** Load + validate a part file (default PartDef export + secret-literal scan). */
export async function loadPartFile(file: string): Promise<PartDef> {
  return tenonLoadPartFile(file) as Promise<PartDef>;
}

/** Load + mount every enabled part file in a directory (best-effort each). */
export async function loadPartsDir(rt: TenonRuntime, dir: string): Promise<string[]> {
  return tenonLoadPartsDir(rt, dir, { disabled: disabledPartIds() });
}

/**
 * Load the trusted repo overlay. Refuses cleanly when <cwd>/.codemode/parts/
 * exists but the project is not trusted — NEVER throws past the caller in
 * daemon boot (recorded as a diagnostic), but the direct call throws so CLI
 * swap paths can surface the refusal.
 */
export async function loadRepoParts(rt: TenonRuntime, cwd = process.cwd()): Promise<string[]> {
  return tenonLoadRepoParts(rt, "codemode", {
    cwd,
    repoDir: repoPartsDir(cwd),
    disabled: disabledPartIds(),
    isTrusted: isProjectTrusted,
  });
}

/** sha256 of a part file (for share manifests / lock entries). */
export function sha256File(path: string): string {
  return sha256Hex(readFileSync(path));
}

export function ensureUserPartsDir(): string {
  const d = userPartsDir();
  mkdirSync(d, { recursive: true });
  return d;
}

// ---------------------------------------------------------------------------
// Clean accessors (null when a slot has no live provider yet)
// ---------------------------------------------------------------------------

function tryUse<T>(rt: TenonRuntime | null | undefined, slot: string, check: (v: unknown) => v is T): T | null {
  try {
    if (!rt) return null;
    const api = rt.use<T>(slot);
    return check(api) ? api : null;
  } catch {
    return null;
  }
}

export function engineOf(rt: TenonRuntime | null | undefined): EngineApi | null {
  return tryUse(rt, ENGINE_SLOT, isEngineApi);
}

export function connectorOf(rt: TenonRuntime | null | undefined): ConnectorApi | null {
  return tryUse(rt, CONNECTOR_SLOT, isConnectorApi);
}

export function policyOf(rt: TenonRuntime | null | undefined): PolicyEngine | null {
  return tryUse(rt, POLICY_SLOT, isPolicyApi);
}

export function compilerOf(rt: TenonRuntime | null | undefined): CompilerApi | null {
  return tryUse(rt, COMPILER_SLOT, isCompilerApi);
}

export function searchOf(rt: TenonRuntime | null | undefined): SearchApi | null {
  return tryUse(rt, SEARCH_SLOT, isSearchApi);
}

export function artifactsOf(rt: TenonRuntime | null | undefined): ArtifactsApi | null {
  return tryUse(rt, ARTIFACTS_SLOT, isArtifactsApi);
}

/** Non-default providers mounted on the compiler slot (extra passes). */
export function extraCompilerPasses(rt: TenonRuntime | null | undefined): CompilerApi[] {
  if (!rt) return [];
  const out: CompilerApi[] = [];
  try {
    for (const e of rt.parts.values()) {
      if (e.def.slot !== COMPILER_SLOT || e.def.id === "compiler.default") continue;
      const api = (e.next?.api ?? e.api) as unknown;
      if (isCompilerApi(api)) out.push(api);
    }
  } catch { /* ignore */ }
  return out;
}

export { definePart };
