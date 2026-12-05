import { type BotTool, type Capability, type RunContext, ToolError } from "@folio/bot";
import { keepFile, makeLocalTime, type SeriesStore } from "@folio/bot/capabilities";
import { Effect, Option, Schema } from "effect";
import { runSandboxed, type SandboxLimits } from "@/lib/server/platform/script-sandbox";

// Calculation the bot does not do in its head: its own JavaScript, run in a WebAssembly sandbox over
// JSON it passes, the series it keeps and the files it names, with hard limits on time, memory and
// size. The sandbox has no host functions: files go in as strings, and what the code writes comes
// back with its result and is kept through the same checks as write_file.

export const COMPUTE = "compute";

const LIMITS: SandboxLimits = {
  millis: 500,
  memoryBytes: 32 * 1_048_576,
  stackBytes: 512 * 1024,
};
const MAX_CODE_CHARS = 10_000;
const MAX_DATA_CHARS = 200_000;
const MAX_RESULT_CHARS = 20_000;
const MAX_SERIES = 10;
const MAX_FILES_READ = 10;
const MAX_FILES_READ_CHARS = 2_000_000;
const MAX_FILES_WRITTEN = 10;

// Each takes numbers or points ({ value }), so a series goes in as it is read.
const HELPERS = `
const values = (xs) => {
  if (!Array.isArray(xs)) throw new TypeError("expected an array of numbers or points");
  return xs.map((x) => (typeof x === "object" && x !== null && "value" in x ? x.value : x));
};
const nonEmpty = (xs, what) => {
  const v = values(xs);
  if (v.length === 0) throw new RangeError(what + " of an empty list");
  return v;
};
const sum = (xs) => values(xs).reduce((a, b) => a + b, 0);
const mean = (xs) => { const v = nonEmpty(xs, "mean"); return sum(v) / v.length; };
const median = (xs) => {
  const v = nonEmpty(xs, "median").slice().sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const min = (xs) => Math.min(...nonEmpty(xs, "min"));
const max = (xs) => Math.max(...nonEmpty(xs, "max"));
const stdev = (xs) => {
  const v = nonEmpty(xs, "stdev");
  if (v.length < 2) throw new RangeError("stdev needs at least two values");
  const m = mean(v);
  return Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / (v.length - 1));
};
const pctChange = (from, to) => {
  if (from === 0) throw new RangeError("pctChange from zero");
  return ((to - from) / Math.abs(from)) * 100;
};
const movingAverage = (xs, n) => {
  const v = values(xs);
  if (!(n >= 1) || n > v.length) throw new RangeError("movingAverage needs 1 <= n <= length");
  return v.slice(n - 1).map((_, i) => mean(v.slice(i, i + n)));
};
const correlation = (xs, ys) => {
  const a = values(xs), b = values(ys);
  if (a.length !== b.length || a.length < 2) throw new RangeError("correlation needs two lists of the same length, at least 2");
  const ma = mean(a), mb = mean(b);
  let s = 0, sa = 0, sb = 0;
  for (let i = 0; i < a.length; i++) { s += (a[i] - ma) * (b[i] - mb); sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2; }
  if (sa === 0 || sb === 0) throw new RangeError("correlation of a constant list");
  return s / Math.sqrt(sa * sb);
};
const round = (x, digits = 2) => { const f = 10 ** digits; return Math.round(x * f) / f; };
`;
const HELPER_NAMES = [
  "values",
  "sum",
  "mean",
  "median",
  "min",
  "max",
  "stdev",
  "pctChange",
  "movingAverage",
  "correlation",
  "round",
];

// A scope of its own, so the code may declare a name a helper has (`const sum = …`): as a function
// parameter it could not.
const ownScope = (code: string): string => `return (() => {\n${code}\n})();`;

const PARAMS = ["data", "series", "files", "writeFile", ...HELPER_NAMES];

/** The script around the bot's code: its inputs as literals, its code as a string it compiles. */
const sandboxSource = (code: string, input: unknown, now: number): string => `"use strict";
(() => {
  Math.random = () => { throw new Error("Math.random is not available: a calculation must give the same result every time"); };
  Date.now = () => ${now};
  ${HELPERS}
  const input = ${JSON.stringify(input)};
  const writes = [];
  const writeFile = (path, content) => {
    if (typeof path !== "string" || typeof content !== "string") throw new TypeError("writeFile(path, content) takes two strings");
    if (writes.length >= ${MAX_FILES_WRITTEN}) throw new RangeError("at most ${MAX_FILES_WRITTEN} files are written per call");
    writes.push({ path, content });
  };
  const run = new Function(${PARAMS.map((name) => JSON.stringify(name)).join(", ")}, ${JSON.stringify(ownScope(code))});
  const result = run(input.data, input.series, Object.freeze(input.files ?? {}), writeFile, ${HELPER_NAMES.join(", ")});
  if (result === undefined) throw new Error("the code returned nothing: end it with return <value>");
  return JSON.stringify({ result, writes }, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new RangeError("the result holds " + value + " (a division by zero, or a value missing?)");
    return value;
  });
})()`;

interface Evaluated {
  readonly result: unknown;
  readonly writes: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}

/** Runs the bot's code in the sandbox: what it returned and the files it wrote, or why it failed. */
const evaluateWithWrites = (
  code: string,
  input: unknown,
  now: number,
): Effect.Effect<Evaluated, ToolError> =>
  Effect.gen(function* () {
    const outcome = yield* Effect.tryPromise({
      try: () => runSandboxed(sandboxSource(code, input, now), LIMITS),
      catch: () => new ToolError({ reason: "the calculator could not start; try again later" }),
    });
    if (!outcome.ok) return yield* new ToolError({ reason: `the code failed: ${outcome.error}` });
    const evaluated = JSON.parse(outcome.json) as Evaluated;
    const size = JSON.stringify(evaluated.result).length;
    if (size > MAX_RESULT_CHARS)
      return yield* new ToolError({
        reason: `the result is ${size} characters, more than ${MAX_RESULT_CHARS}: return only what you need, or write it to a file`,
      });
    return evaluated;
  });

/** Runs the bot's code in the sandbox: the JSON it returned, or why it failed. */
export const evaluate = (
  code: string,
  input: unknown,
  now: number,
): Effect.Effect<unknown, ToolError> =>
  Effect.map(evaluateWithWrites(code, input, now), (evaluated) => evaluated.result);

const Args = Schema.Struct({
  code: Schema.optional(Schema.String),
  script: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Unknown),
  series: Schema.optional(Schema.Array(Schema.String)),
  files: Schema.optional(Schema.Array(Schema.String)),
});
const decode = Schema.decodeUnknownOption(Args);

const computeTool = (ctx: RunContext, series: SeriesStore, timeZone: () => string): BotTool => ({
  name: COMPUTE,
  description: `Calculate instead of doing arithmetic in your head: any figure you give that is not read as it is from a tool result (a sum, a difference, an average, a moving average, a percent change, a share, a ratio, a ranking, a min or max over time, a correlation, a statistic) comes from here, in this run. code is the body of a JavaScript function that returns the answer as JSON; it gets data (what you pass: numbers copied exactly from tool results in this run) and series (each series you name, oldest point first, as [{ at, t, value, source }] with t in epoch ms). Helpers in scope: sum, mean, median, min, max, stdev, pctChange(from, to) in percent, movingAverage(list, n), correlation(xs, ys), round(x, digits); each takes numbers or points. Your files: name them in files and your code reads each as text, files[path]; writeFile(path, text) keeps a file (at most ${MAX_FILES_WRITTEN} a call, the same limits as write_file). A script you run again and again lives in a file: pass its path as script instead of code. It runs in a sandbox: no network, no clock beyond Date.now() fixed at this run's time, no Math.random, at most ${LIMITS.millis} ms. Returns { result } (and written, the files it wrote) or an error naming what failed. Example: { "code": "const v = series['fear-greed'].slice(-7); return { avg: round(mean(v), 1), days: v.length };", "series": ["fear-greed"] }.`,
  parameters: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description:
          "The body of a function (data, series, files, writeFile) that ends with return <JSON value>.",
      },
      script: {
        type: "string",
        description: "Instead of code: the path of one of your files holding the code.",
      },
      files: {
        type: "array",
        items: { type: "string" },
        description: `Paths of your files the code reads as files[path], at most ${MAX_FILES_READ}.`,
      },
      data: { description: "Any JSON your code reads as data." },
      series: {
        type: "array",
        items: { type: "string" },
        description: `Names of series you keep, at most ${MAX_SERIES}; your code reads them as series[name].`,
      },
    },
    additionalProperties: false,
  },
  execute: (args) =>
    Effect.gen(function* () {
      const parsed = decode(args);
      if (Option.isNone(parsed))
        return yield* new ToolError({
          reason:
            "expected { code or script: string, data?: any JSON, series?: string[], files?: string[] }",
        });
      const { data, series: names = [], files: paths = [] } = parsed.value;
      if ((parsed.value.code === undefined) === (parsed.value.script === undefined))
        return yield* new ToolError({ reason: "give code or script, one of them" });
      const code = parsed.value.code ?? (yield* readFile(ctx, parsed.value.script ?? "")).content;
      if (code.trim() === "") return yield* new ToolError({ reason: "code is empty" });
      if (code.length > MAX_CODE_CHARS)
        return yield* new ToolError({ reason: `code is at most ${MAX_CODE_CHARS} characters` });
      if ((JSON.stringify(data) ?? "").length > MAX_DATA_CHARS)
        return yield* new ToolError({ reason: `data is at most ${MAX_DATA_CHARS} characters` });
      if (names.length > MAX_SERIES)
        return yield* new ToolError({ reason: `at most ${MAX_SERIES} series per call` });
      if (paths.length > MAX_FILES_READ)
        return yield* new ToolError({ reason: `at most ${MAX_FILES_READ} files per call` });
      const files: Record<string, string> = {};
      for (const path of paths) files[path] = (yield* readFile(ctx, path)).content;
      const read = Object.values(files).reduce((sum, text) => sum + text.length, 0);
      if (read > MAX_FILES_READ_CHARS)
        return yield* new ToolError({
          reason: `those files hold ${read} characters, more than the ${MAX_FILES_READ_CHARS} one call reads`,
        });
      const kept = new Set((yield* series.list(ctx.owner)).map((item) => item.name));
      const local = makeLocalTime(timeZone());
      const points: Record<string, unknown> = {};
      for (const name of names) {
        if (!kept.has(name))
          return yield* new ToolError({
            reason: `there is no series "${name}"; you keep: ${[...kept].join(", ") || "none"}`,
          });
        points[name] = (yield* series.points(ctx.owner, name)).map((point) => ({
          at: local.format(point.at),
          t: point.at,
          value: point.value,
          ...(point.source !== undefined && { source: point.source }),
        }));
      }
      const { result, writes } = yield* evaluateWithWrites(
        code,
        { data: data ?? null, series: points, files },
        ctx.now,
      );
      const written: Array<string> = [];
      for (const write of writes) {
        yield* keepFile(ctx, write.path, write.content).pipe(
          Effect.mapError((error) =>
            error._tag === "bot/ToolError"
              ? new ToolError({ reason: `writeFile("${write.path}") failed: ${error.reason}` })
              : error,
          ),
        );
        written.push(write.path);
      }
      return { result, ...(written.length > 0 && { written }) };
    }),
});

const readFile = (ctx: RunContext, path: string) =>
  Effect.flatMap(ctx.file(path), (file) =>
    file === undefined
      ? Effect.fail(new ToolError({ reason: `there is no file "${path}"` }))
      : Effect.succeed(file),
  );

export const compute = (series: SeriesStore, timeZone: () => string): Capability => ({
  name: "compute",
  tools: (tools, ctx) => [...tools, computeTool(ctx, series, timeZone)],
});
