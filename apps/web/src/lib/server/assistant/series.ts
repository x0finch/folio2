import {
  DEFAULT_SERIES_CONFIG,
  MAX_REMOVALS_KEPT,
  OWNER_EDITS_NAMESPACE,
  REMOVALS_KEY,
} from "@folio/bot/capabilities";
import { Database, InvalidInput } from "@folio/db";
import { Effect } from "effect";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// The owner's view of the numbers the assistant keeps over time: each series with its recent points,
// and deleting one, which the next run is told of.

/** Enough recent points for a sparkline on the list. */
const RECENT_POINTS = 60;

const REMOVAL_NOTE = {
  namespace: OWNER_EDITS_NAMESPACE,
  key: REMOVALS_KEY,
  keep: MAX_REMOVALS_KEPT,
};

const SeriesName = z.string().trim().min(1).max(64);

export const handleGetSeries = serverFn("getSeries")(function* () {
  const store = (yield* Database).assistant;
  const kept = yield* store.series();
  return yield* Effect.forEach(kept, (series) =>
    Effect.map(store.points(series.name, { last: RECENT_POINTS }), (recent) => ({
      name: series.name,
      unit: series.unit,
      description: series.description,
      source: series.source,
      updatedAt: series.updatedAt,
      points: series.points,
      last: series.last === undefined ? null : { at: series.last.at, value: series.last.value },
      recent: recent.map((point) => ({ at: point.at, value: point.value })),
    })),
  );
});

export const SeriesNameInput = z.object({ name: SeriesName });

/** Every point a series keeps, newest first, with where each was read. */
export const handleGetSeriesPoints = serverFn("getSeriesPoints")(function* (
  data: z.infer<typeof SeriesNameInput>,
) {
  const points = yield* (yield* Database).assistant.points(data.name, {
    last: DEFAULT_SERIES_CONFIG.maxPoints,
  });
  return points.toReversed().map((point) => ({
    at: point.at,
    value: point.value,
    source: point.source ?? null,
  }));
});

/** Deleted with its points, and noted so the next run does not define it again. */
export const handleDeleteSeries = serverFn("deleteSeries")(function* (
  data: z.infer<typeof SeriesNameInput>,
) {
  const removed = yield* (yield* Database).assistant.deleteOwnSeries(data.name, REMOVAL_NOTE);
  if (!removed) return yield* new InvalidInput({ what: "series", why: "not found" });
  return { name: data.name };
});
