// src/parts/artifacts-default.ts — default `codemode.artifacts` provider.
//
// Standalone-ejectable: ZERO relative imports (only `@orkestrate/tenon`
// + `node:*`). The shared ArtifactStore resolves through the `codemode.host`
// slot inside `create(ctx)`; the optional factory arg stays for direct unit
// tests. A minimal compatible store is inlined so ejected copies run cleanly
// from any external directory.
//
// Exposes the shared ArtifactStore (binary/image handles referenced from
// tool results) to Tenon parts that need it, without threading the store
// through every call site.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { definePart } from "@orkestrate/tenon";
import type { PartDef, TenonContext } from "@orkestrate/tenon";

export const ARTIFACTS_PART_ID = "artifacts.default" as const;
export const ARTIFACTS_SLOT_ID = "codemode.artifacts" as const;

/** Real source path for this PartDef (strips loader cache-busters). */
function sourceFileOf(url: string): string {
  return fileURLToPath(url.split("?")[0]!);
}

// --- Inline contracts (no relative imports: ejected files stay runnable) ---

export type ArtifactType = "image" | "audio" | "resource";

export type ArtifactHandle = {
  $artifact: string;
  type: ArtifactType;
  mimeType: string;
  bytes: number;
};

export type ArtifactRecord = {
  id: string;
  type: ArtifactType;
  mimeType: string;
  data: string; // base64
  bytes: number;
  expiresAt: number;
};

/** Minimal host-side zero-copy artifact store (same surface as ArtifactStore). */
export class InlineArtifactStore {
  private items = new Map<string, ArtifactRecord>();
  private order: string[] = [];
  private totalBytes = 0;
  private maxItems: number;
  private maxBytes: number;
  private ttlMs: number;

  constructor(opts: { maxItems?: number; maxBytes?: number; ttlMs?: number } = {}) {
    this.maxItems = opts.maxItems ?? 64;
    this.maxBytes = opts.maxBytes ?? 50 * 1024 * 1024;
    this.ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
  }

  store(type: ArtifactType, mimeType: string, base64: string): ArtifactHandle {
    const id = `art_${randomBytes(16).toString("hex")}`;
    const bytes = Math.floor(base64.length * 0.75);
    const rec: ArtifactRecord = { id, type, mimeType, data: base64, bytes, expiresAt: Date.now() + this.ttlMs };
    this.evictIfNeeded(bytes);
    this.items.set(id, rec);
    this.order.push(id);
    this.totalBytes += bytes;
    return { $artifact: id, type, mimeType, bytes };
  }

  resolve(id: string): ArtifactRecord | null {
    const rec = this.items.get(id);
    if (!rec) return null;
    if (rec.expiresAt < Date.now()) {
      this.delete(id);
      return null;
    }
    // LRU touch.
    this.order = this.order.filter((x) => x !== id);
    this.order.push(id);
    return rec;
  }

  private delete(id: string): void {
    const rec = this.items.get(id);
    if (rec) this.totalBytes -= rec.bytes;
    this.items.delete(id);
    this.order = this.order.filter((x) => x !== id);
  }

  private evictIfNeeded(incoming: number): void {
    while ((this.items.size >= this.maxItems || this.totalBytes + incoming > this.maxBytes) && this.order.length > 0) {
      const oldest = this.order.shift()!;
      this.delete(oldest);
    }
  }
}

export interface ArtifactsApi {
  readonly id: string;
  store: ArtifactStoreLike;
}

/** Structural check for the artifacts contract. */
export function isArtifactsApi(v: unknown): v is ArtifactsApi {
  if (!v || typeof v !== "object") return false;
  const a = v as Record<string, unknown>;
  const store = a["store"] as { store?: unknown } | undefined;
  return typeof a["id"] === "string" && !!store && typeof store.store === "function";
}

/** Any store with the ArtifactStore surface (real or inline). */
export type ArtifactStoreLike = {
  store(type: ArtifactType, mimeType: string, base64: string): ArtifactHandle;
  resolve(id: string): ArtifactRecord | null;
};

/** Host services mounted at `codemode.host` (best-effort: all optional here). */
export type ArtifactsHostServices = {
  artifacts?: ArtifactStoreLike | null;
};

function hostOf(ctx: TenonContext): ArtifactsHostServices {
  try {
    return ctx.use<ArtifactsHostServices>("codemode.host");
  } catch {
    return {};
  }
}

/** Build the default artifacts PartDef closing over the shared store. */
export function createArtifactsPart(store?: ArtifactStoreLike | null): PartDef<ArtifactsApi> {
  return definePart<ArtifactsApi>({
    id: ARTIFACTS_PART_ID,
    slot: ARTIFACTS_SLOT_ID,
    version: "1.0.0",
    slotVersion: "1.0.0",
    kind: "internal",
    sourceFile: sourceFileOf(import.meta.url),
    create: (ctx: TenonContext): ArtifactsApi => {
      const host = hostOf(ctx);
      return { id: ARTIFACTS_PART_ID, store: store ?? host.artifacts ?? new InlineArtifactStore() };
    },
  });
}

/** Default export: what eject emits and swap loads. */
export default createArtifactsPart();
