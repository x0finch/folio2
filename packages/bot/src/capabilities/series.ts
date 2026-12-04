import { Effect, Option, Schema } from "effect";
import type { Capability, RunContext } from "../capability";
import { type BotTool, ToolError } from "../ports";
import type { PointSpan, Section, SeriesPoint, SeriesSummary } from "../types";
import { endOfLocalDay, parseInstant } from "./instants";
import { type LocalTime, MS_PER_DAY, makeLocalTime } from "./local-time";
import { secretProblem } from "./redact";

export const DEFINE_SERIES = "define_series";
export const RECORD_POINTS = "record_points";
export const READ_SERIES = "read_series";
export const DELETE_SERIES = "delete_series";
export const SERIES_SECTION_TITLE = "Numbers you keep";

export interface SeriesConfig {
  readonly maxSeries: number;
  /** Points one series keeps; a new point beyond it drops the oldest. */
  readonly maxPoints: number;
  readonly maxPointsPerCall: number;
  /** Points one read returns. */
  readonly maxRead: number;
  readonly maxTextChars: number;
  readonly maxUnitChars: number;
  readonly timeZone: string;
}

export const DEFAULT_SERIES_CONFIG: SeriesConfig = {
  maxSeries: 30,
  maxPoints: 1_000,
  maxPointsPerCall: 100,
  maxRead: 200,
  maxTextChars: 300,
  maxUnitChars: 24,
  timeZone: "UTC",
};

/** A name the brain and the owner can both type and that reads as an id. */
const SERIES_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** An interval this much longer than the series' usual one is a gap. */
const GAP_FACTOR = 1.5;
/** Fewer points than this have no usual interval to judge a gap by. */
const GAP_MIN_POINTS = 3;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NOON_UTC = "T12:00:00Z";
const NOT_RECORDED = ". Nothing was recorded for it.";

const dayBefore = (date: string): string =>
  new Date(Date.parse(`${date}${NOON_UTC}`) - MS_PER_DAY).toISOString().slice(0, 10);

const DefineArgs = Schema.Struct({
  name: Schema.String,
  unit: Schema.String,
  description: Schema.String,
  source: Schema.String,
});
const PointArg = Schema.Struct({
  value: Schema.Finite,
  at: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
});
const RecordArgs = Schema.Struct({
  series: Schema.String,
  source: Schema.optional(Schema.String),
  points: Schema.Array(PointArg),
});
const ReadArgs = Schema.Struct({
  series: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  last: Schema.optional(Schema.Int),
});
const DeleteArgs = Schema.Struct({ series: Schema.String });

const decodeDefine = Schema.decodeUnknownOption(DefineArgs);
const decodeRecord = Schema.decodeUnknownOption(RecordArgs);
const decodeRead = Schema.decodeUnknownOption(ReadArgs);
const decodeDelete = Schema.decodeUnknownOption(DeleteArgs);

const agoText = (ms: number): string => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
};

const lineOf = (series: SeriesSummary, local: LocalTime, now: number): string => {
  const last =
    series.last === undefined
      ? "no points yet"
      : `${series.points} point(s), latest ${series.last.value} at ${local.format(series.last.at)} (${agoText(now - series.last.at)})`;
  return `- [${series.name}] (${series.unit}) ${series.description} Source: ${series.source}. ${last}.`;
};

const definitionOf = (series: SeriesSummary, local: LocalTime) => ({
  name: series.name,
  unit: series.unit,
  description: series.description,
  source: series.source,
  points: series.points,
  first_at: series.first === undefined ? null : local.format(series.first.at),
  last: series.last === undefined ? null : pointOf(series.last, local),
});

const pointOf = (point: SeriesPoint, local: LocalTime) => ({
  at: local.format(point.at),
  value: point.value,
  ...(point.source !== undefined && { source: point.source }),
});

const median = (values: ReadonlyArray<number>): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
};

/** Where consecutive points are further apart than the series' usual spacing. */
export const gapsIn = (
  points: ReadonlyArray<SeriesPoint>,
): ReadonlyArray<{ readonly after: number; readonly before: number }> => {
  if (points.length < GAP_MIN_POINTS) return [];
  const intervals = points.slice(1).map((point, index) => point.at - (points[index]?.at ?? 0));
  const usual = median(intervals);
  if (!(usual > 0)) return [];
  return intervals.flatMap((interval, index) => {
    const after = points[index];
    const before = points[index + 1];
    return interval > usual * GAP_FACTOR && after !== undefined && before !== undefined
      ? [{ after: after.at, before: before.at }]
      : [];
  });
};

/**
 * Numbers the bot keeps over time, each series named and explained: it defines one, records points
 * read from a tool or a page, reads them back, and deletes what is no longer wanted. A wake-up and
 * its skill can keep one going.
 */
export const series = (config: Partial<SeriesConfig> = {}): Capability => {
  const settings = { ...DEFAULT_SERIES_CONFIG, ...config };
  const { maxSeries, maxPoints, maxPointsPerCall, maxRead, maxTextChars, maxUnitChars } = settings;
  const local = makeLocalTime(settings.timeZone);

  const find = (ctx: RunContext, name: string) =>
    Effect.gen(function* () {
      const wanted = name.trim().toLowerCase();
      const all = yield* ctx.series();
      const found = all.find((item) => item.name === wanted);
      if (found !== undefined) return found;
      return yield* new ToolError({
        reason: `there is no series "${wanted}"; you keep: ${all.length === 0 ? "none" : all.map((item) => item.name).join(", ")}. ${DEFINE_SERIES} first.`,
      });
    });

  const textProblem = (field: string, text: string, max: number): string | undefined => {
    if (text.trim() === "") return `${field} cannot be empty`;
    if (text.length > max) return `${field} is at most ${max} characters`;
    return secretProblem(text);
  };

  const define = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeDefine(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason: "expected { name, unit, description, source }, all strings",
        });
      const name = parsed.value.name.trim().toLowerCase();
      if (!SERIES_NAME.test(name))
        return yield* new ToolError({
          reason: `"${parsed.value.name}" is not a series name: lowercase letters, digits, - and _, at most 48, starting with a letter or digit`,
        });
      const problem =
        textProblem("unit", parsed.value.unit, maxUnitChars) ??
        textProblem("description", parsed.value.description, maxTextChars) ??
        textProblem("source", parsed.value.source, maxTextChars);
      if (problem !== undefined) return yield* new ToolError({ reason: problem });
      const all = yield* ctx.series();
      const existing = all.find((item) => item.name === name);
      if (existing === undefined && all.length >= maxSeries)
        return yield* new ToolError({
          reason: `you keep ${all.length} series, the limit; delete one you no longer need first`,
        });
      const saved = yield* ctx.draft.putSeries({
        name,
        unit: parsed.value.unit.trim(),
        description: parsed.value.description.trim(),
        source: parsed.value.source.trim(),
      });
      return {
        ...definitionOf(saved, local),
        message: `${existing === undefined ? "Defined" : "Updated"} series ${name}. It keeps its newest ${maxPoints} points; older ones are dropped.`,
      };
    });

  /**
   * One point as it is stored, or why it is refused. A date is that day's value: stored at its
   * close, or now while the day is still going, and it replaces whatever that day already holds.
   */
  const checkPoint = (
    point: typeof PointArg.Type,
    shared: string | undefined,
    now: number,
  ): { readonly point: SeriesPoint; readonly day?: PointSpan } | string => {
    const source = (point.source ?? shared)?.trim();
    if (source === undefined || source === "")
      return ` has no source: say where the value was read (a tool and field, or a page)${NOT_RECORDED}`;
    const problem = textProblem("source", source, maxTextChars);
    if (problem !== undefined) return `: ${problem}${NOT_RECORDED}`;
    const date = point.at?.trim();
    if (date !== undefined && DATE_ONLY.test(date)) {
      if (date > local.dateKey(now))
        return `.at is a day after today in the user's zone; a point records a value already read${NOT_RECORDED}`;
      const close = endOfLocalDay(date, local);
      const start = endOfLocalDay(dayBefore(date), local) + 1;
      return {
        point: { at: Math.min(close, now), value: point.value, source },
        day: { from: start, to: close },
      };
    }
    const at = date === undefined ? now : parseInstant(date, now, local);
    if (typeof at === "string") return `.at: ${at}${NOT_RECORDED}`;
    if (at > now)
      return `.at is in the future; a point records a value already read${NOT_RECORDED}`;
    return { point: { at, value: point.value, source } };
  };

  const record = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeRecord(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason:
            "expected { series: string, source?: string, points: [{ value: number, at?: string, source?: string }] }",
        });
      const found = yield* find(ctx, parsed.value.series);
      const { points } = parsed.value;
      if (points.length === 0) return yield* new ToolError({ reason: "points is empty" });
      if (points.length > maxPointsPerCall)
        return yield* new ToolError({ reason: `at most ${maxPointsPerCall} points per call` });
      const added: Array<SeriesPoint> = [];
      const days: Array<PointSpan> = [];
      const refused: Array<string> = [];
      for (const [index, point] of points.entries()) {
        const checked = checkPoint(point, parsed.value.source, ctx.now);
        if (typeof checked === "string") {
          refused.push(`points[${index}]${checked}`);
          continue;
        }
        added.push(checked.point);
        if (checked.day !== undefined) days.push(checked.day);
      }
      if (added.length === 0)
        return yield* new ToolError({
          reason: `${refused.map((reason) => reason.replace(NOT_RECORDED, "")).join("; ")}. Nothing was recorded.`,
        });
      ctx.draft.putPoints(found.name, added, maxPoints, days);
      const after = (yield* ctx.series()).find((item) => item.name === found.name) ?? found;
      return {
        series: found.name,
        recorded: added.map((point) => pointOf(point, local)),
        ...(refused.length > 0 && { refused }),
        points: after.points,
        ...(after.points >= maxPoints && {
          note: `The series is at its limit of ${maxPoints} points: each new point drops the oldest.`,
        }),
      };
    });

  const read = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeRead(args ?? {});
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason: "expected { series?: string, from?: string, to?: string, last?: integer }",
        });
      if (parsed.value.series === undefined)
        return { series: (yield* ctx.series()).map((item) => definitionOf(item, local)) };
      const found = yield* find(ctx, parsed.value.series);
      const bound = (text: string | undefined, field: string) =>
        text === undefined
          ? Effect.succeed(undefined)
          : Effect.flatMap(
              Effect.sync(() => parseInstant(text, ctx.now, local)),
              (at) =>
                typeof at === "string"
                  ? Effect.fail(new ToolError({ reason: `${field}: ${at}` }))
                  : Effect.succeed(at),
            );
      const from = yield* bound(parsed.value.from, "from");
      const to = yield* bound(parsed.value.to, "to");
      const last = Math.min(Math.max(parsed.value.last ?? maxRead, 1), maxRead);
      const points = yield* ctx.points(found.name, { from, to, last });
      const matching = (yield* ctx.points(found.name, { from, to })).length;
      return {
        ...definitionOf(found, local),
        points_returned: points.length,
        ...(matching > points.length && {
          note: `${matching} points match; only the newest ${points.length} are returned. Narrow from/to to read older ones.`,
        }),
        gaps: gapsIn(points).map(
          (gap) =>
            `no point between ${local.format(gap.after)} and ${local.format(gap.before)}, longer than this series' usual spacing`,
        ),
        values: points.map((point) => pointOf(point, local)),
      };
    });

  const remove = (args: unknown, ctx: RunContext) =>
    Effect.gen(function* () {
      const parsed = decodeDelete(args);
      if (Option.isNone(parsed)) return yield* new ToolError({ reason: "expected { series }" });
      const found = yield* find(ctx, parsed.value.series);
      ctx.draft.deleteSeries(found.name);
      return { deleted: found.name, points_deleted: found.points };
    });

  const tools = (ctx: RunContext): ReadonlyArray<BotTool> => [
    // A private run keeps nothing, and a point would carry what was said into later runs.
    ...(ctx.trigger.private
      ? []
      : [
          {
            name: DEFINE_SERIES,
            summary: "Start keeping a series of numbers over time, or correct one's definition",
            description: `Start keeping a series of numbers over time, or correct one's definition (same name: updated in place, its points kept). Use it when the user asks you to track a figure, or when a job you do needs a figure's past values that no tool keeps (a share, a ratio, an index read from a page). name: a short id (lowercase, digits, - and _). unit: what a value is measured in ("%", "USD", "points"). description: what one value means, so a later run and the user can read it alone. source: where every value comes from, in words (the tool and field, or the page). At most ${maxSeries} series, each keeping its newest ${maxPoints} points.`,
            parameters: {
              type: "object",
              properties: {
                name: { type: "string" },
                unit: { type: "string" },
                description: { type: "string" },
                source: { type: "string" },
              },
              required: ["name", "unit", "description", "source"],
              additionalProperties: false,
            },
            execute: (args: unknown) => define(args, ctx),
          },
          {
            name: RECORD_POINTS,
            description: `Add values to a series you defined. Record only a value you read in this run, from a tool result or a page, exactly as it was given (or as compute returned it from those), and say where in source; never a remembered or estimated one. at: when the value was true, "now" or left out for now, a date (YYYY-MM-DD in the user's zone: that day's value, today's included), or a time with a zone offset; a value read with an "as of" time takes that time. A dated point replaces every point that day already holds, so a series kept once a day takes dates; a point at the same time as an earlier one replaces it. A point that cannot be recorded is listed in refused and the others are kept. At most ${maxPointsPerCall} per call.`,
            parameters: {
              type: "object",
              properties: {
                series: { type: "string" },
                source: {
                  type: "string",
                  description: "Where these values were read; a point's own source overrides it.",
                },
                points: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      value: { type: "number" },
                      at: { type: "string" },
                      source: { type: "string" },
                    },
                    required: ["value"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["series", "points"],
              additionalProperties: false,
            },
            execute: (args: unknown) => record(args, ctx),
          },
          {
            name: DELETE_SERIES,
            description:
              "Delete a series and all its points, when the user no longer wants it tracked or it was defined by mistake. It cannot be undone.",
            parameters: {
              type: "object",
              properties: { series: { type: "string" } },
              required: ["series"],
              additionalProperties: false,
            },
            execute: (args: unknown) => remove(args, ctx),
          },
        ]),
    {
      name: READ_SERIES,
      description: `Read a series you keep: its definition and its values, oldest first, each with when it was true and where it was read, and gaps where points are further apart than the series usually is (a missed day is a gap, not an unchanged value). from and to: "now", a date (YYYY-MM-DD, that day's close in the user's zone) or a time with a zone offset; last: only the newest that many (at most ${maxRead}). Without series, lists every series you keep. To average, compare or otherwise calculate over the values, pass the series name to compute.`,
      parameters: {
        type: "object",
        properties: {
          series: { type: "string" },
          from: { type: "string" },
          to: { type: "string" },
          last: { type: "integer", minimum: 1, maximum: maxRead },
        },
        additionalProperties: false,
      },
      execute: (args: unknown) => read(args, ctx),
    },
  ];

  return {
    name: "series",
    recall: (ctx) =>
      Effect.map(
        ctx.series(),
        (kept): ReadonlyArray<Section> =>
          kept.length === 0
            ? []
            : [
                {
                  title: SERIES_SECTION_TITLE,
                  body: [
                    "Series you keep with record_points; read_series gives their values, compute calculates over them.",
                    ...kept.map((item) => lineOf(item, local, ctx.now)),
                  ].join("\n"),
                },
              ],
      ),
    tools: (gathered, ctx) => [...gathered, ...tools(ctx)],
  };
};
