// The upstreams a sync round asks, answered from the bench's own book: what each seeded account
// holds (`balance` changes it) priced at the bench market (`prices` moves it). The production
// adapters parse these answers, so a sync on the bench is the shipped sync on made-up holdings.

const BINANCE_HOSTS = new Set(["api.binance.com", "fapi.binance.com", "dapi.binance.com"]);
const BLOCKBOOK_HOST = /^btc\d\.trezor\.io$/;
const RABBY_HOST = "api.rabby.io";
const COINGECKO_HOSTS = new Set(["api.coingecko.com", "pro-api.coingecko.com"]);
const SIMPLE_PRICE_PATH = "/api/v3/simple/price";
const SATS_PER_BTC = 100_000_000;
const MS_PER_SECOND = 1_000;
/** Rabby's slug and chain id for Ethereum mainnet, the seeded wallet's chain. */
const ETH_CHAIN = { id: "eth", community_id: 1 };
export const USDC_ON_ETHEREUM = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

interface CannedHolding {
  readonly symbol: string;
  readonly amount: number;
  /** A DeFi position's protocol; spot when absent. */
  readonly protocol?: string;
}

export interface CannedAccount {
  readonly connectorId: "evm" | "bitcoin" | "binance";
  holdings: Array<CannedHolding>;
}

export interface CannedMarket {
  /** USD and 24h move by symbol. */
  readonly bySymbol: () => ReadonlyMap<
    string,
    { readonly usd: number; readonly change24hPct: number }
  >;
  /** CoinGecko id by symbol. */
  readonly coinOf: (symbol: string) => string | undefined;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const holdingsOf = (book: ReadonlyMap<string, CannedAccount>, connectorId: string) =>
  [...book.values()]
    .filter((account) => account.connectorId === connectorId)
    .flatMap((a) => a.holdings);

const binance = (path: string, book: ReadonlyMap<string, CannedAccount>, market: CannedMarket) => {
  switch (path) {
    case "/api/v3/account":
      return json({
        balances: holdingsOf(book, "binance").map((holding) => ({
          asset: holding.symbol,
          free: holding.amount.toFixed(8),
          locked: "0.00000000",
        })),
      });
    case "/api/v3/ticker/price":
      return json(
        [...market.bySymbol()].map(([symbol, quote]) => ({
          symbol: `${symbol}USDT`,
          price: quote.usd.toFixed(2),
        })),
      );
    // Its other wallets are empty.
    case "/fapi/v2/account":
      return json({ totalWalletBalance: "0", assets: [], positions: [] });
    case "/dapi/v1/account":
      return json({ assets: [], positions: [] });
    case "/sapi/v1/asset/get-funding-asset":
      return json([]);
    case "/sapi/v1/simple-earn/flexible/position":
    case "/sapi/v1/simple-earn/locked/position":
      return json({ rows: [], total: 0 });
    default:
      return json({ code: -1121, msg: `bench: no route ${path}` }, 404);
  }
};

const blockbook = (path: string, book: ReadonlyMap<string, CannedAccount>) => {
  const address = /^\/api\/v2\/address\/([^/]+)$/.exec(path)?.[1];
  if (address === undefined) return json({ error: `bench: no route ${path}` }, 404);
  const btc = holdingsOf(book, "bitcoin")
    .filter((holding) => holding.symbol === "BTC")
    .reduce((sum, holding) => sum + holding.amount, 0);
  return json({
    address: decodeURIComponent(address),
    balance: String(Math.round(btc * SATS_PER_BTC)),
    unconfirmedBalance: "0",
  });
};

const rabbyToken = (holding: CannedHolding, market: CannedMarket) => ({
  id: holding.symbol === "ETH" ? ETH_CHAIN.id : USDC_ON_ETHEREUM,
  chain: ETH_CHAIN.id,
  symbol: holding.symbol,
  name: holding.symbol,
  amount: holding.amount,
  price: market.bySymbol().get(holding.symbol)?.usd ?? 0,
});

const rabby = (path: string, book: ReadonlyMap<string, CannedAccount>, market: CannedMarket) => {
  const held = holdingsOf(book, "evm");
  switch (path) {
    case "/v1/chain/list":
      return json([ETH_CHAIN]);
    case "/v1/user/cache_token_list":
      return json(
        held.filter((holding) => holding.protocol === undefined).map((h) => rabbyToken(h, market)),
      );
    case "/v1/user/complex_protocol_list": {
      const protocols = [...new Set(held.flatMap((h) => (h.protocol ? [h.protocol] : [])))];
      return json(
        protocols.map((name) => ({
          id: name,
          name,
          portfolio_item_list: [
            {
              name: "Lending",
              detail: {
                supply_token_list: held
                  .filter((holding) => holding.protocol === name)
                  .map((holding) => rabbyToken(holding, market)),
              },
            },
          ],
        })),
      );
    }
    default:
      return json({ error: `bench: no route ${path}` }, 404);
  }
};

const coingecko = (url: URL, market: CannedMarket, now: number) => {
  if (url.pathname !== SIMPLE_PRICE_PATH)
    // The reference jobs (catalogue, platforms) find nothing new; prices are all the bench moves.
    return json(url.pathname.startsWith("/api/v3/coins") ? [] : {});
  const ids = new Set((url.searchParams.get("ids") ?? "").split(","));
  const at = Math.floor(now / MS_PER_SECOND);
  return json(
    Object.fromEntries(
      [...market.bySymbol()].flatMap(([symbol, quote]) => {
        const coin = market.coinOf(symbol);
        return coin === undefined || !ids.has(coin)
          ? []
          : [[coin, { usd: quote.usd, usd_24h_change: quote.change24hPct, last_updated_at: at }]];
      }),
    ),
  );
};

/** The canned answer for `url`, or undefined when no canned upstream lives there. */
export const cannedUpstream = (
  url: URL,
  book: ReadonlyMap<string, CannedAccount>,
  market: CannedMarket,
  now: number,
): Response | undefined => {
  if (BINANCE_HOSTS.has(url.hostname)) return binance(url.pathname, book, market);
  if (BLOCKBOOK_HOST.test(url.hostname)) return blockbook(url.pathname, book);
  if (url.hostname === RABBY_HOST) return rabby(url.pathname, book, market);
  if (COINGECKO_HOSTS.has(url.hostname)) return coingecko(url, market, now);
  return undefined;
};
