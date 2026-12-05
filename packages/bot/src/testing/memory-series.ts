import { Effect } from "effect";
import type {
  PointQuery,
  PointSpan,
  Series,
  SeriesPoint,
  SeriesStore,
  SeriesSummary,
} from "../capabilities/series";

/** The points that match a query, oldest first. */
const selectPoints = (
  points: ReadonlyArray<SeriesPoint>,
  query: PointQuery = {},
): ReadonlyArray<SeriesPoint> => {
  const matching = points
    .filter(
      (point) =>
        (query.from === undefined || point.at >= query.from) &&
        (query.to === undefined || point.at <= query.to),
    )
    .toSorted((a, b) => a.at - b.at);
  return query.last === undefined ? matching : matching.slice(-query.last);
};

/** `points` after adding `added` (same time replaces), keeping the newest `keep`. */
const mergePoints = (
  points: ReadonlyArray<SeriesPoint>,
  added: ReadonlyArray<SeriesPoint>,
  keep: number,
  replacing: ReadonlyArray<PointSpan> = [],
): ReadonlyArray<SeriesPoint> => {
  const kept = points.filter(
    (point) => !replacing.some((span) => point.at >= span.from && point.at <= span.to),
  );
  const byAt = new Map(kept.map((point) => [point.at, point]));
  for (const point of added) byAt.set(point.at, point);
  return [...byAt.values()].toSorted((a, b) => a.at - b.at).slice(-keep);
};

const summarize = (series: Series, points: ReadonlyArray<SeriesPoint>): SeriesSummary => ({
  ...series,
  points: points.length,
  first: points.at(0),
  last: points.at(-1),
});

const rowKey = (owner: string, name: string): string => `${owner}\n${name}`;

/** A series store in memory, behaving as the database one does. */
export const makeMemorySeriesStore = (): SeriesStore => {
  const definitions = new Map<string, Series>();
  const kept = new Map<string, ReadonlyArray<SeriesPoint>>();
  return {
    list: (owner) =>
      Effect.sync(() =>
        [...definitions]
          .filter(([key]) => key.startsWith(`${owner}\n`))
          .map(([key, series]) => summarize(series, kept.get(key) ?? []))
          .toSorted((a, b) => a.name.localeCompare(b.name)),
      ),
    points: (owner, series, query) =>
      Effect.sync(() => selectPoints(kept.get(rowKey(owner, series)) ?? [], query)),
    put: (owner, series) =>
      Effect.sync(() => {
        definitions.set(rowKey(owner, series.name), series);
      }),
    remove: (owner, name) =>
      Effect.sync(() => {
        definitions.delete(rowKey(owner, name));
        kept.delete(rowKey(owner, name));
      }),
    putPoints: (owner, series, points, keep, replacing) =>
      Effect.sync(() => {
        const key = rowKey(owner, series);
        kept.set(key, mergePoints(kept.get(key) ?? [], points, keep, replacing));
      }),
  };
};
