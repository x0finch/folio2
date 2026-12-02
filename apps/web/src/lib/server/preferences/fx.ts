import { Database, type DbRequest, type NotFound, type SnapshotWithBalances } from "@folio/db";
import { Oracle } from "@folio/oracle";
import type { TokenRef } from "@folio/oracle-basic";
import { Effect, Option } from "effect";
import { heldUnitPrice, type PricedBalance } from "@/lib/core/portfolio";
import { injectManualSnapshots } from "@/lib/server/manual/store";

// USD per unit of the display currency; the only read entry. No network: USD is 1, otherwise any cached rate
// however old (soft expiry). Returns `undefined` when unavailable, so the page shows USD instead of failing;
// callers don't need the cause. Rates are refreshed only by the hourly `fx` queue job, so a brand-new user may
// miss for the first hour (the switcher then says so).
// A crypto currency (BTC, ETH) converts at the price its coin is valued at in the user's holdings, so N BTC
// always reads ₿N; the fx quote is only the fallback for a coin the user holds no price for.
export const displayRate = (
  code: string,
): Effect.Effect<number | undefined, NotFound, Database | Oracle | DbRequest> =>
  code === "USD"
    ? Effect.succeed(1)
    : Effect.gen(function* () {
        const { fx } = yield* Oracle;
        const coin = fx.coinRef(code);
        const held = Option.isSome(coin) ? yield* coinUnitPrice(coin.value) : undefined;
        return held ?? Option.getOrUndefined(yield* fx.resolve(code));
      });

// The coin's value ÷ amount across the user's active accounts, priced as the overview prices them
// (valuation mode, venue prices, manual ledgers); its market price when none is held.
const coinUnitPrice = (
  ref: TokenRef,
): Effect.Effect<number | undefined, NotFound, Database | Oracle | DbRequest> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const { tokens } = yield* Oracle;
    const [records, accounts, latest, settings] = yield* Effect.all(
      [tokens.enrichAll(), db.accounts.list(), db.snapshots.latestRaw(), db.settings.get()],
      { concurrency: "unbounded" },
    );
    const coin = [...records.values()].find((r) => r.ref === ref);
    if (!coin) return undefined;
    const active = accounts.filter((a) => a.archivedAt == null);
    const manual = new Map<string, SnapshotWithBalances>();
    yield* injectManualSnapshots(active, manual);
    const synced = new Set(active.filter((a) => !manual.has(a.id)).map((a) => a.id));
    const balances: PricedBalance[] = latest.balances
      .filter((r) => synced.has(r[0]))
      .map(([, id, amount, usdValue, kind, selfPrice, , tokenId, metaJson]) => ({
        id,
        amount,
        usdValue,
        kind,
        selfPrice,
        tokenId,
        metaJson,
      }));
    for (const s of manual.values()) balances.push(...s.balances);
    return heldUnitPrice(balances, coin.id, coin.price?.unitPrice, settings.valuationMode);
  });
