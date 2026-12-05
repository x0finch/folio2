import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, describe, expect, it } from "vitest";
import type { Bot, BrainInput } from "../src";
import type { SeriesStore } from "../src/capabilities/series";
import {
  DEFINE_SERIES,
  DELETE_SERIES,
  READ_SERIES,
  RECORD_POINTS,
  SERIES_SECTION_TITLE,
  series,
} from "../src/capabilities/series";
import { callTool, makeMemorySeriesStore, SILENT } from "../src/testing";
import { HOUR, makeRig, OWNER, run } from "./rig";

let kept: SeriesStore;
beforeEach(() => {
  kept = makeMemorySeriesStore();
});

/** The test clock starts at 1970-01-01T00:00Z. */
const DAY = 24 * HOUR;

const steps =
  (results: Array<unknown>, ...calls: ReadonlyArray<readonly [string, unknown]>) =>
  (input: BrainInput) =>
    Effect.as(
      Effect.forEach(calls, ([name, args]) =>
        Effect.map(callTool(input, name, args), (result) => {
          results.push(result);
        }),
      ),
      SILENT,
    );

const ask = (bot: Bot, id: string, extra: { private?: boolean } = {}) =>
  Effect.andThen(bot.receive({ id, provenance: "owner", text: "hi", ...extra }), bot.drain);

const FEAR_GREED = {
  name: "fear-greed",
  unit: "points",
  description: "The fear and greed index, 0 to 100.",
  source: "http_get of the index page, the headline number",
};

describe("it keeps numbers over time", () => {
  it("defines a series, records points with their source, and reads them back oldest first with gaps", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [DEFINE_SERIES, FEAR_GREED],
            [
              RECORD_POINTS,
              {
                series: "fear-greed",
                source: "index page",
                points: [
                  { value: 40, at: "1969-12-29" },
                  { value: 44, at: "1969-12-30" },
                  { value: 41, at: "1969-12-30" },
                  { value: 52, at: "1970-01-01T00:00:00Z", source: "index page, today" },
                ],
              },
            ],
            [READ_SERIES, { series: "fear-greed" }],
          ),
        );
        yield* ask(bot, "m1");
        expect(results[2]).toMatchObject({
          name: "fear-greed",
          unit: "points",
          points: 3,
          gaps: [],
          values: [
            { at: "Mon 29 Dec 1969, 23:59 (UTC)", value: 40, source: "index page" },
            { at: "Tue 30 Dec 1969, 23:59 (UTC)", value: 41, source: "index page" },
            { at: "Thu 1 Jan 1970, 00:00 (UTC)", value: 52, source: "index page, today" },
          ],
        });
        expect(yield* kept.points(OWNER, "fear-greed")).toHaveLength(3);

        // A week later, with a missed day in between.
        yield* TestClock.adjust(2 * DAY);
        rig.brain.script(
          steps(
            results,
            [
              RECORD_POINTS,
              { series: "fear-greed", source: "index page", points: [{ value: 60 }] },
            ],
            [READ_SERIES, { series: "fear-greed", from: "1969-12-29" }],
          ),
        );
        yield* ask(bot, "m2");
        expect(results[4]).toMatchObject({
          values: [{ value: 40 }, { value: 41 }, { value: 52 }, { value: 60 }],
          gaps: [
            "no point between Thu 1 Jan 1970, 00:00 (UTC) and Sat 3 Jan 1970, 00:00 (UTC), longer than this series' usual spacing",
          ],
        });
      }),
    ));

  it("lists what it keeps in every run's picture: name, unit, points and the latest value", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script(
          steps(
            [],
            [DEFINE_SERIES, FEAR_GREED],
            [RECORD_POINTS, { series: "fear-greed", source: "page", points: [{ value: 52 }] }],
          ),
        );
        yield* ask(bot, "m1");
        yield* TestClock.adjust(3 * HOUR);
        yield* ask(bot, "m2");
        const picture = rig.brain.inputs
          .at(-1)
          ?.picture.find((section) => section.title === SERIES_SECTION_TITLE)?.body;
        expect(picture).toContain(
          "- [fear-greed] (points) The fear and greed index, 0 to 100. Source: http_get of the index page, the headline number. 1 point(s), latest 52 at Thu 1 Jan 1970, 00:00 (UTC) (3 h ago).",
        );
      }),
    ));

  it("refuses a point without a source, one in the future, and one for a series it does not keep", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [DEFINE_SERIES, FEAR_GREED],
            [RECORD_POINTS, { series: "fear-greed", points: [{ value: 1 }] }],
            [
              RECORD_POINTS,
              { series: "fear-greed", source: "page", points: [{ value: 1, at: "1970-01-02" }] },
            ],
            [RECORD_POINTS, { series: "btc-share", source: "page", points: [{ value: 1 }] }],
            [DEFINE_SERIES, { ...FEAR_GREED, name: "Fear Greed!" }],
          ),
        );
        yield* ask(bot, "m1");
        expect(results.slice(1)).toEqual([
          {
            failed:
              "points[0] has no source: say where the value was read (a tool and field, or a page). Nothing was recorded.",
          },
          {
            failed:
              "points[0].at is a day after today in the user's zone; a point records a value already read. Nothing was recorded.",
          },
          {
            failed: 'there is no series "btc-share"; you keep: fear-greed. define_series first.',
          },
          {
            failed:
              '"Fear Greed!" is not a series name: lowercase letters, digits, - and _, at most 48, starting with a letter or digit',
          },
        ]);
        expect(yield* kept.points(OWNER, "fear-greed")).toEqual([]);
      }),
    ));

  it("keeps only the newest points a series may hold, and at most so many series", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept, { maxPoints: 2, maxSeries: 1 })]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [DEFINE_SERIES, FEAR_GREED],
            [
              RECORD_POINTS,
              {
                series: "fear-greed",
                source: "page",
                points: [
                  { value: 1, at: "1969-12-29" },
                  { value: 2, at: "1969-12-30" },
                  { value: 3, at: "1969-12-31" },
                ],
              },
            ],
            [DEFINE_SERIES, { ...FEAR_GREED, name: "btc-share" }],
          ),
        );
        yield* ask(bot, "m1");
        expect(results[1]).toMatchObject({
          points: 2,
          note: "The series is at its limit of 2 points: each new point drops the oldest.",
        });
        expect(results[2]).toEqual({
          failed: "you keep 1 series, the limit; delete one you no longer need first",
        });
        expect((yield* kept.points(OWNER, "fear-greed")).map((p) => p.value)).toEqual([2, 3]);
      }),
    ));

  it("keeps what a run wrote before it failed, and deletes a series with its points", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        rig.brain.script((input) =>
          Effect.andThen(callTool(input, DEFINE_SERIES, FEAR_GREED), () =>
            Effect.die("the brain crashed"),
          ),
        );
        yield* ask(bot, "m1");
        // The store is the capability's own: a write lands when the tool is called.
        expect(yield* kept.list(OWNER)).toMatchObject([{ name: "fear-greed", points: 0 }]);

        rig.brain.script(
          steps(
            [],
            [DEFINE_SERIES, FEAR_GREED],
            [RECORD_POINTS, { series: "fear-greed", source: "page", points: [{ value: 5 }] }],
          ),
          steps([], [DELETE_SERIES, { series: "fear-greed" }]),
        );
        yield* ask(bot, "m2");
        expect(yield* kept.list(OWNER)).toMatchObject([{ name: "fear-greed", points: 1 }]);
        yield* ask(bot, "m3");
        expect(yield* kept.list(OWNER)).toEqual([]);
        expect(yield* kept.points(OWNER, "fear-greed")).toEqual([]);
      }),
    ));

  it("can read but not write in a private conversation", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* ask(bot, "p1", { private: true });
        const names = rig.brain.inputs.at(-1)?.tools.map((tool) => tool.name);
        expect(names).toContain(READ_SERIES);
        expect(names).not.toContain(RECORD_POINTS);
        expect(names).not.toContain(DEFINE_SERIES);
      }),
    ));
});

describe("a date-only point is that day's value", () => {
  const values = () =>
    Effect.map(kept.points(OWNER, "fear-greed"), (points) =>
      points.map((point) => [point.at, point.value]),
    );
  const record = (points: ReadonlyArray<Record<string, unknown>>) =>
    [RECORD_POINTS, { series: "fear-greed", source: "page", points }] as const;

  it("takes today's date as now, and a later write for the same day replaces it", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* TestClock.adjust(10 * HOUR);
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(results, [DEFINE_SERIES, FEAR_GREED], record([{ value: 5, at: "1970-01-01" }])),
        );
        yield* ask(bot, "m1");
        expect(results[1]).toMatchObject({ recorded: [{ value: 5 }] });
        expect(yield* values()).toEqual([[10 * HOUR, 5]]);

        yield* TestClock.adjust(5 * HOUR);
        rig.brain.script(steps(results, record([{ value: 6, at: "1970-01-01" }])));
        yield* ask(bot, "m2");
        expect(yield* values()).toEqual([[15 * HOUR, 6]]);

        yield* TestClock.adjust(DAY);
        rig.brain.script(steps(results, record([{ value: 7, at: "1970-01-01" }])));
        yield* ask(bot, "m3");
        expect(yield* values()).toEqual([[DAY - 1, 7]]);
      }),
    ));

  it("replaces a point recorded as now with the same day's dated point the next day", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        yield* TestClock.adjust(10 * HOUR);
        rig.brain.script(steps([], [DEFINE_SERIES, FEAR_GREED], record([{ value: 5 }])));
        yield* ask(bot, "m1");
        yield* TestClock.adjust(DAY);
        rig.brain.script(steps([], record([{ value: 7, at: "1970-01-01" }, { value: 8 }])));
        yield* ask(bot, "m2");
        expect(yield* values()).toEqual([
          [DAY - 1, 7],
          [DAY + 10 * HOUR, 8],
        ]);
      }),
    ));

  it("records the good points and says which were refused and why", () =>
    run(
      Effect.gen(function* () {
        const rig = makeRig([series(kept)]);
        const bot = yield* rig.boot();
        yield* bot.drain;
        const results: Array<unknown> = [];
        rig.brain.script(
          steps(
            results,
            [DEFINE_SERIES, FEAR_GREED],
            [
              RECORD_POINTS,
              {
                series: "fear-greed",
                points: [
                  { value: 1, source: "page" },
                  { value: 2, source: "page", at: "1970-01-02" },
                  { value: 3 },
                ],
              },
            ],
          ),
        );
        yield* ask(bot, "m1");
        expect(results[1]).toMatchObject({
          recorded: [{ value: 1 }],
          refused: [
            "points[1].at is a day after today in the user's zone; a point records a value already read. Nothing was recorded for it.",
            "points[2] has no source: say where the value was read (a tool and field, or a page). Nothing was recorded for it.",
          ],
        });
        expect(yield* values()).toEqual([[0, 1]]);
      }),
    ));
});
