// src/artifacts.ts — host-side zero-copy artifact store.
import { randomBytes } from "node:crypto";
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

export function isArtifactHandle(v: unknown): v is ArtifactHandle {
  return !!v && typeof v === "object" && typeof (v as Record<string, unknown>)["$artifact"] === "string";
}

const MAX_ITEMS = 64;
const MAX_BYTES = 50 * 1024 * 1024;
const TTL_MS = 10 * 60 * 1000;

export class ArtifactStore {
  private items = new Map<string, ArtifactRecord>();
  private order: string[] = [];
  private totalBytes = 0;

  store(type: ArtifactType, mimeType: string, base64: string): ArtifactHandle {
    const id = `art_${randomBytes(16).toString("hex")}`;
    const bytes = Math.floor(base64.length * 0.75);
    const rec: ArtifactRecord = { id, type, mimeType, data: base64, bytes, expiresAt: Date.now() + TTL_MS };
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
    this.pruneExpired();
    while ((this.items.size >= MAX_ITEMS || this.totalBytes + incoming > MAX_BYTES) && this.order.length > 0) {
      this.delete(this.order[0]!);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, rec] of [...this.items]) {
      if (rec.expiresAt < now) this.delete(id);
    }
  }

  size(): number {
    return this.items.size;
  }
}

/** Walk a value and collect artifact handles + explicit ids. */
export function collectArtifactHandles(value: unknown, explicitIds?: string[]): ArtifactHandle[] {
  const found: ArtifactHandle[] = [];
  const seen = new Set<string>();
  const push = (h: ArtifactHandle) => {
    if (!seen.has(h.$artifact)) {
      seen.add(h.$artifact);
      found.push(h);
    }
  };
  const walk = (v: unknown): void => {
    if (isArtifactHandle(v)) {
      push(v);
      return;
    }
    if (typeof v === "string" && explicitIds?.includes(v)) {
      // explicit id string: synthesize a handle shell (resolution happens upstream).
      push({ $artifact: v, type: "image", mimeType: "application/octet-stream", bytes: 0 });
      return;
    }
    if (Array.isArray(v)) {
      for (const el of v) walk(el);
      return;
    }
    if (v && typeof v === "object") {
      for (const val of Object.values(v as Record<string, unknown>)) walk(val);
    }
  };
  walk(value);
  if (explicitIds) {
    for (const id of explicitIds) {
      if (!seen.has(id)) {
        seen.add(id);
        found.push({ $artifact: id, type: "image", mimeType: "application/octet-stream", bytes: 0 });
      }
    }
  }
  return found;
}

/** Convert artifact handles to native MCP content blocks using the store. */
export function handlesToMcpContent(
  handles: ArtifactHandle[],
  store: ArtifactStore,
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const h of handles) {
    const rec = store.resolve(h.$artifact);
    if (!rec) continue;
    if (rec.type === "image" || h.type === "image") {
      blocks.push({ type: "image", data: rec.data, mimeType: rec.mimeType || h.mimeType });
    } else if (rec.type === "audio" || h.type === "audio") {
      blocks.push({ type: "audio", data: rec.data, mimeType: rec.mimeType || h.mimeType });
    } else {
      blocks.push({ type: "resource", resource: { uri: `artifact:${rec.id}`, mimeType: rec.mimeType, blob: rec.data } });
    }
  }
  return blocks;
}
