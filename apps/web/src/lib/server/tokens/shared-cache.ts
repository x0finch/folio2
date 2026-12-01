import { getLogger } from "@logtape/logtape";
import { Effect } from "effect";
import type { TokenOption } from "@/lib/core/token-model";
import { NAMER } from "@/lib/server/oracle";
import { createMemoryCache, type MemoryCache } from "@/lib/server/platform/memory-cache";

const tokenLog = getLogger(["folio", "web", "tokens"]);

// In-process cache for the catalogue / search endpoints, shared across users (no userId in the key):
// both are user-independent upstream data. Each user's catalogue still lives per-user in the database.
// The key must include the source name: with a user-selectable source a source-less key
// would silently serve one vendor's catalogue to someone who chose another.

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const CATALOGUE_CACHE_TTL_MS = 10 * 60 * 1000;
/** The catalogue is ~300 KB of JSON; the rest is room for a few thousand search results. */
const TOKEN_CACHE_MAX_BYTES = 8 * 1024 * 1024;

const cacheFor = (ttlMs: number): MemoryCache<TokenOption[]> =>
  createMemoryCache({ maxBytes: TOKEN_CACHE_MAX_BYTES, ttlMs });

export const searchCache = cacheFor(SEARCH_CACHE_TTL_MS);
export const catalogueCache = cacheFor(CATALOGUE_CACHE_TTL_MS);

/** Cached value, or `load` and remember its result. A failed `load` stores nothing. */
export const sharedCached = <E, R>(
  cache: MemoryCache<TokenOption[]>,
  path: string,
  load: Effect.Effect<TokenOption[], E, R>,
): Effect.Effect<TokenOption[], E, R> =>
  Effect.suspend(() => {
    const key = `${NAMER}/${path}`;
    const op = path.split("?")[0]; // log the endpoint, never the search term
    const hit = cache.get(key);
    if (hit) {
      tokenLog.debug("shared cache: hit", { op });
      return Effect.succeed(hit);
    }
    return Effect.tap(load, (out) =>
      Effect.sync(() => cache.set(key, out, JSON.stringify(out).length)),
    );
  });
