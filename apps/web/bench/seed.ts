import { registry as connectorRegistry, getConnector } from "@folio/connectors";
import { Database } from "@folio/db";
import { tokenTicket } from "@folio/oracle-basic";
import { tokenRef } from "@folio/oracle-ref";
import { Effect } from "effect";
import { sealCreds, toInputSpec } from "@/lib/server/creds";
import { createManualAccount } from "@/lib/server/manual/store";
import { NAMER } from "@/lib/server/oracle";
import { config } from "@/lib/server/platform/config";
import { runForUser } from "@/lib/server/runtime";
import { type CannedAccount, USDC_ON_ETHEREUM } from "./canned-upstreams";

// A believable portfolio, written through the same `@folio/db` ops the server test kits wrap
// (the kits pin themselves to a test database at import, so the bench cannot load them): an EVM
// wallet with a DeFi position, an exchange account, a Bitcoin address and a manual account, with
// prices and a month of daily history.

const DAY_MS = 86_400_000;
/** Past snapshots sit an hour before the day mark, so yesterday's is the one the 24h change reads. */
const PAST_OFFSET_MS = 3_600_000;
const HISTORY_DAYS = 45;
/** Prices drift and wobble backwards from today, so history has a trend, a dip and a 24h move. */
const DRIFT_PER_DAY = 0.004;
const WOBBLE = 0.03;
const WOBBLE_PERIOD_DAYS = 5;

interface SeedToken {
  readonly coin: string;
  readonly symbol: string;
  readonly name: string;
  readonly usd: number;
  readonly change24hPct: number;
}

const TOKENS = {
  btc: { coin: "bitcoin", symbol: "BTC", name: "Bitcoin", usd: 97_250, change24hPct: 1.8 },
  eth: { coin: "ethereum", symbol: "ETH", name: "Ethereum", usd: 3_410, change24hPct: -2.4 },
  sol: { coin: "solana", symbol: "SOL", name: "Solana", usd: 182.4, change24hPct: 5.1 },
  usdc: { coin: "usd-coin", symbol: "USDC", name: "USD Coin", usd: 1, change24hPct: 0 },
} as const satisfies Record<string, SeedToken>;

type TokenKey = keyof typeof TOKENS;

interface SeedBalance {
  readonly token: TokenKey;
  readonly amount: number;
  readonly kind?: "spot" | "defi";
  readonly protocol?: string;
}

interface SeedAccount {
  readonly label: string;
  readonly connectorId: "evm" | "bitcoin" | "binance";
  readonly platform: string;
  readonly creds: Record<string, string>;
  readonly balances: ReadonlyArray<SeedBalance>;
}

const SYNCED: ReadonlyArray<SeedAccount> = [
  {
    label: "Main wallet",
    connectorId: "evm",
    platform: "evm:1",
    creds: { address: "0x8ba1f109551bd432803012645ac136ddd64dba72" },
    balances: [
      { token: "eth", amount: 6.5 },
      { token: "usdc", amount: 4_200 },
      { token: "eth", amount: 2, kind: "defi", protocol: "Aave V3" },
    ],
  },
  {
    label: "Binance",
    connectorId: "binance",
    platform: "binance",
    creds: { apiKey: "bench-api-key", secret: "bench-api-secret" },
    balances: [
      { token: "sol", amount: 120 },
      { token: "btc", amount: 0.15 },
      { token: "usdc", amount: 1_500 },
    ],
  },
  {
    label: "BTC savings",
    connectorId: "bitcoin",
    platform: "bitcoin",
    creds: { addressOrXpub: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq" },
    balances: [{ token: "btc", amount: 0.42 }],
  },
];

const priceOnDay = (token: SeedToken, daysAgo: number): number => {
  if (daysAgo === 0) return token.usd;
  if (daysAgo === 1) return token.usd / (1 + token.change24hPct / 100);
  const wobble = WOBBLE * Math.sin(daysAgo / WOBBLE_PERIOD_DAYS + token.symbol.length);
  return token.usd * (1 - DRIFT_PER_DAY * daysAgo + wobble);
};

/** Picked from the token search, as the form does: the same BTC the other accounts hold. */
const MANUAL = { label: "Cold storage", symbol: "BTC", unitPrice: 97_250, amount: 0.5 };

/** The seed's coins by symbol, with their CoinGecko id, price now and a day before. */
export const SEED_COINS: Readonly<
  Record<string, { readonly coin: string; readonly usd: number; readonly dayBefore: number }>
> = Object.fromEntries(
  Object.values(TOKENS).map((token) => [
    token.symbol,
    { coin: token.coin, usd: token.usd, dayBefore: priceOnDay(token, 1) },
  ]),
);

/** The refs the canned exchange and chains build for each coin, as their adapters do. */
const UPSTREAM_REFS: Record<TokenKey, ReadonlyArray<string>> = {
  btc: [tokenRef.issued("binance", "BTC"), tokenRef.native("bitcoin")],
  eth: [tokenRef.issued("binance", "ETH"), tokenRef.native("evm:1")],
  sol: [tokenRef.issued("binance", "SOL")],
  usdc: [tokenRef.issued("binance", "USDC"), tokenRef.contract("evm:1", USDC_ON_ETHEREUM)],
};

/** What each synced account holds at the start, as the canned upstreams answer it; `balance` changes it. */
export const seedBook = (): Map<string, CannedAccount> =>
  new Map(
    SYNCED.map((account) => [
      account.label,
      {
        connectorId: account.connectorId,
        holdings: account.balances.map((balance) => ({
          symbol: TOKENS[balance.token].symbol,
          amount: balance.amount,
          ...(balance.protocol !== undefined && { protocol: balance.protocol }),
        })),
      },
    ]),
  );

/** USD per unit of the fiat currencies an owner may pick. */
const FX_USD_PER_UNIT: Record<string, number> = { EUR: 1.08, GBP: 1.27, JPY: 0.0067, CNY: 0.14 };

/** Seeds `userId`'s portfolio as of `now`. Returns the account ids by label. */
export const seedPortfolio = async (
  userId: string,
  now: number,
  exec: (text: string, ...params: unknown[]) => Promise<unknown>,
): Promise<Record<string, string>> => {
  const tokenIds = new Map<TokenKey, string>();
  for (const [key, token] of Object.entries(TOKENS) as Array<[TokenKey, SeedToken]>) {
    // Every ref a canned upstream names this coin by, so a sync lands on the seeded token.
    const refs = [tokenRef.issued(NAMER, token.coin), ...UPSTREAM_REFS[key]].map((ref) => {
      const cut = ref.indexOf("/");
      return { namer: ref.slice(0, cut), localName: ref.slice(cut + 1) };
    });
    const id = await runForUser(
      userId,
      Effect.flatMap(Database, (db) =>
        db.transfer.importToken({ symbol: token.symbol, name: token.name }, refs),
      ),
    );
    await exec(
      "UPDATE tokens SET unit_price = ?, change_24h = ?, price_as_of = ? WHERE id = ?",
      token.usd,
      token.change24hPct,
      now,
      id,
    );
    tokenIds.set(key, id);
  }

  const ids: Record<string, string> = {};
  for (const account of SYNCED) {
    const specs = getConnector(connectorRegistry, account.connectorId)?.account.creds ?? [];
    const creds = await sealCreds(specs.map(toInputSpec), account.creds, config("SECRETS_KEY"));
    const created = await runForUser(
      userId,
      Effect.flatMap(Database, (db) =>
        db.accounts.create({
          connectorId: account.connectorId,
          platform: account.platform,
          label: account.label,
          creds: JSON.stringify(creds),
        }),
      ),
    );
    ids[account.label] = created.id;
    for (let daysAgo = HISTORY_DAYS; daysAgo >= 0; daysAgo--) {
      const balances = account.balances.map((balance) => {
        const token = TOKENS[balance.token];
        const price = priceOnDay(token, daysAgo);
        return {
          amount: balance.amount,
          usdValue: balance.amount * price,
          kind: balance.kind ?? "spot",
          tokenId: tokenIds.get(balance.token) ?? "",
          platform: account.platform,
          selfPrice: price,
          meta: balance.protocol === undefined ? undefined : { protocol: balance.protocol },
        };
      });
      await runForUser(
        userId,
        Effect.flatMap(Database, (db) =>
          db.snapshots.write(created.id, {
            takenAt: daysAgo === 0 ? now : now - daysAgo * DAY_MS - PAST_OFFSET_MS,
            totalUsd: balances.reduce((sum, balance) => sum + balance.usdValue, 0),
            balances,
          }),
        ),
      );
    }
  }

  const manual = await runForUser(
    userId,
    createManualAccount(
      MANUAL.label,
      JSON.stringify([
        {
          symbol: MANUAL.symbol,
          unitPrice: MANUAL.unitPrice,
          amount: MANUAL.amount,
          ticket: tokenTicket.encode(tokenRef.issued(NAMER, TOKENS.btc.coin)),
        },
      ]),
    ),
  );
  ids[MANUAL.label] = manual.id;
  // Held all along, as the synced accounts are: history would otherwise read its opening as a gain.
  await exec(
    "UPDATE manual_activity SET occurred_at = ? WHERE account_id = ?",
    now - HISTORY_DAYS * DAY_MS - PAST_OFFSET_MS,
    manual.id,
  );
  // As the fx job leaves them: USD per unit, read however old.
  for (const [code, usdPerUnit] of Object.entries(FX_USD_PER_UNIT))
    await exec(
      "INSERT INTO user_cache (user_id, k, v, expires_at) VALUES (?, ?, ?, ?)",
      userId,
      `fx:${code}`,
      JSON.stringify(usdPerUnit),
      now,
    );
  return ids;
};
