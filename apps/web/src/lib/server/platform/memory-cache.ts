/** A bounded in-process cache: entries expire after their TTL, and the least recently used go first when the byte budget is full. */
export interface MemoryCache<V> {
  get(key: string): V | undefined;
  /** `bytes` is the caller's measure of the value; one larger than the whole budget is not stored. */
  set(key: string, value: V, bytes: number): void;
}

interface Entry<V> {
  readonly value: V;
  readonly bytes: number;
  readonly expiresAt: number;
}

export function createMemoryCache<V>(options: {
  readonly maxBytes: number;
  readonly ttlMs: number;
}): MemoryCache<V> {
  // A Map iterates in insertion order, so re-inserting on read keeps the oldest-used entry first.
  const entries = new Map<string, Entry<V>>();
  let used = 0;

  const drop = (key: string, entry: Entry<V>): void => {
    entries.delete(key);
    used -= entry.bytes;
  };

  return {
    get: (key) => {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        drop(key, entry);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },

    set: (key, value, bytes) => {
      const previous = entries.get(key);
      if (previous) drop(key, previous);
      if (bytes > options.maxBytes) return;
      for (const [oldestKey, oldest] of entries) {
        if (used + bytes <= options.maxBytes) break;
        drop(oldestKey, oldest);
      }
      entries.set(key, { value, bytes, expiresAt: Date.now() + options.ttlMs });
      used += bytes;
    },
  };
}
