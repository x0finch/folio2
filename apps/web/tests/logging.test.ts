import { configure, type LogRecord } from "@logtape/logtape";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { logCategory, logTapeLogger } from "@/lib/server/effect-log";
import { LOG_LEVELS, resolveLogLevel } from "@/lib/server/entry/log-level";
import { afterResponse, afterResponseSettled } from "@/lib/server/platform/after-response";

const captured: LogRecord[] = [];

beforeEach(async () => {
  captured.length = 0;
  await configure({
    reset: true,
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [{ category: ["folio"], sinks: ["capture"], lowestLevel: "debug" }],
  });
});

// Forwards Effect logs to LogTape. It runs on error paths, so if it throws, a degradation becomes a 500.
const run = <A>(effect: Effect.Effect<A>) =>
  Effect.runPromise(Effect.provide(effect, logTapeLogger));

describe("Effect log → LogTape", () => {
  it("warning + annotations → LogTape warning + properties", async () => {
    await run(
      Effect.logWarning("oracle: upstream fetch failed, serving local data").pipe(
        Effect.annotateLogs({ at: "tokens.priceOf", error: "UpstreamRateLimitError", status: 429 }),
      ),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.level).toBe("warning");
    expect(captured[0]?.category).toEqual(["folio", "oracle"]);
    expect(captured[0]?.properties).toMatchObject({
      at: "tokens.priceOf",
      error: "UpstreamRateLimitError",
      status: 429,
    });
    expect(captured[0]?.message.join("")).toContain("upstream fetch failed");
  });

  it("each of the four levels maps to its own; debug is not raised to info", async () => {
    await run(
      Effect.all([
        Effect.logError("boom"),
        Effect.logWarning("careful"),
        Effect.logInfo("fyi"),
        // The threshold here is All; level filtering is left to LogTape's config.
        Effect.logDebug("noise"),
      ]),
    );
    expect(captured.map((r) => r.level)).toEqual(["error", "warning", "info", "debug"]);
  });

  // One forwarder routes by category; a second logger per area would write every line twice.
  it("logCategory picks the category; untagged lines go to oracle", async () => {
    await run(
      Effect.all([Effect.logInfo("synced").pipe(logCategory("sync")), Effect.logInfo("priced")]),
    );
    expect(captured.map((r) => r.category)).toEqual([
      ["folio", "sync"],
      ["folio", "oracle"],
    ]);
  });
});

describe("resolveLogLevel", () => {
  it("valid levels pass through", () => {
    for (const level of LOG_LEVELS) {
      expect(resolveLogLevel(level)).toBe(level);
    }
  });

  it("unset: info", () => {
    expect(resolveLogLevel(undefined)).toBe("info");
    expect(resolveLogLevel("")).toBe("info");
  });

  it('a misspelling like "warn": falls back to info and reports the ignored value', () => {
    const onUnknown = vi.fn();
    expect(resolveLogLevel("warn", onUnknown)).toBe("info");
    expect(onUnknown).toHaveBeenCalledWith("warn");
  });
});

describe("afterResponse", () => {
  it("does not wait for the work, and `afterResponseSettled` does", async () => {
    let finish = () => {};
    let done = false;
    afterResponse(
      new Promise<void>((resolve) => {
        finish = () => {
          done = true;
          resolve();
        };
      }),
    );
    expect(done).toBe(false);

    let settledEarly = false;
    const settled = afterResponseSettled().then(() => {
      settledEarly = !done;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish();
    await settled;
    expect(settledEarly).toBe(false);
    expect(done).toBe(true);
  });

  it("a failure is logged with its message and never becomes an unhandled rejection", async () => {
    afterResponse(Promise.reject(new Error("cache write failed")));
    await afterResponseSettled();

    const errors = captured.filter((record) => record.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.properties).toEqual({ error: "cache write failed" });
  });
});
