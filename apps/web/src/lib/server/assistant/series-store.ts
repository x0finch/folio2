import { ToolError } from "@folio/bot";
import type { SeriesStore } from "@folio/bot/capabilities";
import { Database, type DbRequest } from "@folio/db";
import { Cause, Effect } from "effect";
import { forUser } from "@/lib/server/runtime";

// Where the numbers the assistant tracks are kept: Folio's own tables, written as the owner the
// tool runs for, the moment the tool is called.

const asOwner = <A>(
  owner: string,
  use: (store: Database["Service"]["assistant"]) => Effect.Effect<A, never, DbRequest>,
): Effect.Effect<A, ToolError> =>
  forUser(
    owner,
    Effect.flatMap(Database, (db) => use(db.assistant)),
  ).pipe(
    // A run cut short stays cut; any other failure is the model's to work around.
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () =>
        Effect.logWarning("assistant series store failed").pipe(
          Effect.annotateLogs({ owner }),
          Effect.andThen(
            Effect.fail(new ToolError({ reason: "the series could not be reached right now" })),
          ),
        ),
    ),
  ) as Effect.Effect<A, ToolError>;

export const folioSeriesStore: SeriesStore = {
  list: (owner) => asOwner(owner, (store) => store.series()),
  points: (owner, series, query) => asOwner(owner, (store) => store.points(series, query)),
  put: (owner, series) => asOwner(owner, (store) => store.putSeries(series)),
  remove: (owner, name) => asOwner(owner, (store) => Effect.asVoid(store.deleteSeries(name))),
  putPoints: (owner, series, points, keep, replacing) =>
    asOwner(owner, (store) => store.putPoints({ series, points, keep, replacing })),
};
