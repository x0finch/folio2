// Pure state only (no timers / DOM / React) so it can be fully unit-tested.

/** Fail-closed: with no cache (server value unknown yet) hide until the server value arrives. */
export function resolveInitialEnabled(cached: boolean | null): boolean {
  return cached ?? true;
}

/** How long one tapped figure stays readable before it blurs again. */
export const PEEK_MS = 5_000;

/** Value is "1" | "0". */
export const HIDE_BALANCES_CACHE_KEY = "folio_hide_balances";

export function parseCachedHideBalances(raw: string | null): boolean | null {
  if (raw === "1") return true;
  if (raw === "0") return false;
  return null;
}

export function serializeHideBalances(value: boolean): string {
  return value ? "1" : "0";
}
