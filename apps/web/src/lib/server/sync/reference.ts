import { Database, type DbRequest, type SnapshotWithBalances } from "@folio/db";
import { Oracle } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Effect, Schema } from "effect";
import { defineJob } from "@/lib/server/jobs/define";
import { forUser } from "@/lib/server/runtime";
import { recordDefiLogosOf } from "./defi-logos";
import { warmPlatforms } from "./platforms";

// Non-price reference warming: fx, platforms, catalogue, DeFi logos. Each is TTL-gated and degrades
// on upstream failure, so idempotent.

const log = getLogger(["folio", "jobs", "reference"]);

type Work = Effect.Effect<void, never, Database | Oracle | DbRequest>;

/** All currencies in one call; no upstream inside the 6h TTL. */
const refreshFx: Work = Effect.flatMap(Oracle, (o) => o.fx.warm());

/**
 * The only path that keeps the catalogue current: writes never refresh it and the picker only does
 * when opened, so without this newly top-1000 tokens would never be recognised. Weekly TTL.
 */
const refreshCatalogue: Work = Effect.flatMap(Oracle, (o) => o.tokens.refreshCatalogue()).pipe(
  Effect.flatMap((rows) => Effect.sync(() => log.debug("catalogue warmed", { rows }))),
);

const withLatest = (work: (snapshots: SnapshotWithBalances[]) => Work): Work =>
  Effect.flatMap(
    Effect.flatMap(Database, (db) => db.snapshots.latest()),
    work,
  );

// All four carry only `userId`, provided by `forUser`; each is its own job so each fails and retries on its own.
const userReferenceJob = <const K extends string>(kind: K, work: Work) =>
  defineJob({
    kind,
    payload: { userId: Schema.NonEmptyString },
    // Fails only on defects (database, bugs); upstream errors are already degraded.
    run: ({ userId }) => forUser(userId, work),
  });

/** All fx rates in one call; no upstream inside the 6h TTL. */
export const fxJob = userReferenceJob("fx", refreshFx);
/** Chains seen in the latest snapshot; fetches the chain list only when missing or stale. */
export const platformsJob = userReferenceJob("platforms", withLatest(warmPlatforms));
/** Top-N token catalogue; one-week TTL, so most runs make no upstream calls. */
export const catalogueJob = userReferenceJob("catalogue", refreshCatalogue);
/** DeFi protocol logos gathered from the latest snapshot. No upstream. */
export const defiLogosJob = userReferenceJob("defi-logos", withLatest(recordDefiLogosOf));
