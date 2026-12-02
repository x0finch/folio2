import { binance } from "./balance/binance/upstream";
import { blockbook } from "./balance/blockbook/upstream";
import { bybit } from "./balance/bybit/upstream";
import { coinstats } from "./balance/coinstats/upstream";
import { custom } from "./balance/custom/upstream";
import { hyperliquid } from "./balance/hyperliquid/upstream";
import { okx } from "./balance/okx/upstream";
import { rabby } from "./balance/rabby/upstream";
import { zerion } from "./balance/zerion/upstream";
import { coingecko } from "./market/coingecko/upstream";

// Every `defineUpstream` in this package (a test fails on one left out), in the order Settings lists their keys.
export const UPSTREAMS = [
  zerion,
  coinstats,
  rabby,
  blockbook,
  binance,
  okx,
  bybit,
  hyperliquid,
  custom,
  coingecko,
] as const;

interface DeploymentKey {
  readonly key: string;
  readonly label: string;
}

/**
 * The deployment keys an upstream can't run without (`keys`, not `optionalKeys`), named by its label.
 * Per-account keys (CEX creds) aren't deployment keys, and optional ones only raise a limit.
 */
export const REQUIRED_DEPLOYMENT_KEYS: readonly DeploymentKey[] = UPSTREAMS.flatMap((upstream) =>
  (upstream.keys ?? []).map((key) => ({ key, label: upstream.label })),
);

const LABELS: ReadonlyMap<string, string> = new Map(UPSTREAMS.map((u) => [u.id, u.label]));

/** The display name for an upstream id (the `upstream` of its errors); undefined for an unknown id. */
export const upstreamLabel = (id: string): string | undefined => LABELS.get(id);

/** Every environment name an upstream reads (keys and base overrides): all the app passes them. */
export const DEPLOYMENT_ENV_NAMES: readonly string[] = [
  ...new Set(UPSTREAMS.flatMap((upstream) => upstream.envNames)),
];
