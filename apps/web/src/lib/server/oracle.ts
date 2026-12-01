import { DatabaseForOracle, GlobalDatabase } from "@folio/db";
import { GlobalRefIndexService, type OracleServices, oracleLayer } from "@folio/oracle";
import { COINGECKO_ID, coinGeckoUpstreamLayers } from "@folio/upstreams";
import { Layer } from "effect";
import { upstreamKeys } from "./platform/config";

// Composition point of the reference layer, and the only file that knows both the database store
// and the CoinGecko adapter (`@folio/oracle` knows neither). Built once per process: no
// connections and no user inside; db ops read the user from context when they run.

// The db layer is vendor-neutral, so the app passes the namer to reads keyed by it.
// Taken from the adapter's constant, not the service: the service would read config at module load.
export const NAMER = COINGECKO_ID;

// One layer per upstream port (fx, platform, token identity): they happen to be one vendor today,
// but the service layer doesn't know that. All come from one `coinGeckoUpstreamLayers`, so one connection.
//
// Construction makes only headers and closures; no fiber, timer or I/O handle. The keys are
// deployment-wide, so freezing one into it can't leak across requests.
const upstreams = () => {
  const cg = coinGeckoUpstreamLayers(upstreamKeys());
  return Layer.mergeAll(cg.token, cg.fx, cg.platform, cg.namer);
};

// `namer` is passed in because the db layer is vendor-neutral and `Namer` would make db consume an oracle service.
const dbForOracle = () => Layer.merge(DatabaseForOracle.layer(COINGECKO_ID), GlobalDatabase.layer);

/** Sealed reference layer: its three domain services plus the userless `GlobalDatabase` (cron needs it to list users). `DatabaseForOracle` is deliberately not exposed to handlers. */
export const oracleServices = (): Layer.Layer<OracleServices | GlobalDatabase> =>
  Layer.provide(oracleLayer, Layer.merge(dbForOracle(), upstreams())).pipe(
    Layer.provideMerge(GlobalDatabase.layer),
  );

/** The userless ref-index maintenance service; its `GlobalDatabase` comes from whoever runs it. */
export const refIndexService = (): Layer.Layer<GlobalRefIndexService, never, GlobalDatabase> =>
  Layer.provide(GlobalRefIndexService.layer, coinGeckoUpstreamLayers(upstreamKeys()).token);
