import { getLogger } from "@logtape/logtape";
import { createMemoryCache } from "@/lib/server/platform/memory-cache";

const logoLog = getLogger(["folio", "web", "logos"]);

// In-process cache of logo bytes, keyed only by the upstream image URL.
// Never key by path id / user: token ids are per-user rows and defi URLs come from the user's own synced
// meta, so path keys would let one user's URL decide what another sees (cross-user poisoning).
// Only upstream 200 + raster content-type is stored; transient failures and non-images must not be pinned.
// The browser keeps its own copy (`serve.ts` Cache-Control), so this only saves the origin hop for
// the first view per browser. A failed write never blocks: the next request goes to the origin again.

/** Logos barely change; the browser's SWR window is the same 30 days. */
export const LOGO_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A few thousand typical logos (5-20 KB each). */
export const LOGO_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** A larger body is not a logo worth a slot; it is still served, just not kept. */
export const LOGO_MAX_ENTRY_BYTES = 512 * 1024;

export interface CachedLogo {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string;
}

const cache = createMemoryCache<CachedLogo>({
  maxBytes: LOGO_CACHE_MAX_BYTES,
  ttlMs: LOGO_CACHE_TTL_MS,
});

export const matchLogo = (upstream: string): CachedLogo | null => cache.get(upstream) ?? null;

/** Callers have confirmed 200 + raster. Reads `body` to its end or to the entry cap; never throws. */
export async function storeLogo(
  upstream: string,
  body: ReadableStream<Uint8Array>,
  contentType: string,
): Promise<void> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > LOGO_MAX_ENTRY_BYTES) {
        // Not awaited: a tee'd branch's cancel settles only once the other branch is done too.
        void reader.cancel().catch(() => {});
        return;
      }
      parts.push(value);
    }
  } catch (err) {
    logoLog.warn("logo cache: read failed", {
      error: err instanceof Error ? err.message : "unknown",
    });
    return;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  cache.set(upstream, { bytes, contentType }, size);
}
