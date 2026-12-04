/** Counts calls per key in fixed windows, in process: enough to keep one caller from flooding. */
export interface Throttle {
  /** Counts this call; false once the key has had its fill for the current window. */
  allow(key: string): boolean;
}

export function createThrottle(options: {
  readonly limit: number;
  readonly windowMs: number;
  /** Keys tracked at once; the oldest window goes first. */
  readonly maxKeys: number;
}): Throttle {
  const windows = new Map<string, { readonly startedAt: number; count: number }>();
  return {
    allow: (key) => {
      const now = Date.now();
      const current = windows.get(key);
      if (current !== undefined && now - current.startedAt < options.windowMs) {
        current.count += 1;
        return current.count <= options.limit;
      }
      windows.delete(key);
      if (windows.size >= options.maxKeys) {
        const oldest = windows.keys().next().value;
        if (oldest !== undefined) windows.delete(oldest);
      }
      windows.set(key, { startedAt: now, count: 1 });
      return true;
    },
  };
}
