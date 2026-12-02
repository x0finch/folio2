import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { configure, type LogRecord } from "@logtape/logtape";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createShutdown,
  SHUTDOWN_DEADLINE_MS,
  type ShutdownSteps,
  watchProcess,
} from "@/lib/server/platform/shutdown";

// One ordered shutdown per process, whatever starts it: a signal, a second signal, an uncaught
// exception or an unhandled rejection. Past the deadline the process exits regardless.

/** Room after the deadline for the exit itself, before the platform's hard kill. */
const KILL_MARGIN_MS = 5_000;

const secondsIn = (file: string, pattern: RegExp): number => {
  const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
  const match = pattern.exec(text);
  if (!match?.[1]) throw new Error(`${file}: ${pattern} not found`);
  return Number(match[1]) * 1000;
};

const captured: LogRecord[] = [];

const rig = (overrides: Partial<ShutdownSteps> = {}) => {
  const steps: string[] = [];
  const exits: number[] = [];
  let deadlineAt = 0;
  const shutdown = createShutdown({
    stopListening: async () => {
      steps.push("stop listening");
    },
    stopBackground: async (at) => {
      deadlineAt = at;
      steps.push("stop background");
    },
    exit: (code) => exits.push(code),
    ...overrides,
  });
  return { shutdown, steps, exits, deadlineAt: () => deadlineAt };
};

beforeEach(async () => {
  captured.length = 0;
  vi.useFakeTimers();
  await configure({
    reset: true,
    sinks: { capture: (record: LogRecord) => captured.push(record) },
    loggers: [{ category: ["folio"], sinks: ["capture"], lowestLevel: "debug" }],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createShutdown", () => {
  it("the deadline sits comfortably below Fly's kill_timeout and compose's stop_grace_period", () => {
    const fly = secondsIn("fly.toml", /^kill_timeout = "(\d+)s"$/m);
    const compose = secondsIn("docker-compose.yml", /^\s+stop_grace_period: (\d+)s$/m);
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThanOrEqual(fly - KILL_MARGIN_MS);
    expect(SHUTDOWN_DEADLINE_MS).toBeLessThanOrEqual(compose - KILL_MARGIN_MS);
  });

  it("a signal stops the listener, then the background with the deadline, and exits 0", async () => {
    const { shutdown, steps, exits, deadlineAt } = rig();
    const startedAt = Date.now();
    await shutdown.stop("SIGTERM");
    expect(steps).toEqual(["stop listening", "stop background"]);
    expect(deadlineAt()).toBe(startedAt + SHUTDOWN_DEADLINE_MS);
    expect(exits).toEqual([0]);
  });

  it("a second signal joins the running shutdown instead of starting another", async () => {
    const { shutdown, steps, exits } = rig();
    await Promise.all([shutdown.stop("SIGTERM"), shutdown.stop("SIGINT")]);
    expect(steps).toEqual(["stop listening", "stop background"]);
    expect(exits).toEqual([0]);
  });

  it("a crash logs its error, runs the same ordered stop and exits 1", async () => {
    const { shutdown, steps, exits } = rig();
    await shutdown.fail("uncaughtException", new Error("boom in a timer"));
    expect(steps).toEqual(["stop listening", "stop background"]);
    expect(exits).toEqual([1]);
    const fatal = captured.find((record) => record.level === "fatal");
    expect(fatal?.properties).toMatchObject({
      origin: "uncaughtException",
      error: "boom in a timer",
    });
  });

  it("a crash during a signal's shutdown makes it exit 1, without a second stop", async () => {
    let release = () => {};
    const { shutdown, steps, exits } = rig({
      stopBackground: () =>
        new Promise<void>((resolve) => {
          steps.push("stop background");
          release = resolve;
        }),
    });
    const stopping = shutdown.stop("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    const crashed = shutdown.fail("unhandledRejection", "late rejection");
    release();
    await Promise.all([stopping, crashed]);
    expect(steps).toEqual(["stop listening", "stop background"]);
    expect(exits).toEqual([1]);
  });

  it("a failing step is logged and exits 1", async () => {
    const { shutdown, exits } = rig({
      stopBackground: async () => {
        throw new Error("pool would not close");
      },
    });
    await shutdown.stop("SIGTERM");
    expect(exits).toEqual([1]);
    expect(captured.some((record) => record.message.join("").includes("shutdown failed"))).toBe(
      true,
    );
  });

  it("a step that never settles: exits 1 at the deadline, not before", async () => {
    const { shutdown, exits } = rig({ stopBackground: () => new Promise<void>(() => {}) });
    void shutdown.stop("SIGTERM");
    await vi.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([1]);
  });
});

describe("watchProcess", () => {
  const watched = () => {
    const target = new EventEmitter();
    const calls: string[] = [];
    watchProcess(target as unknown as NodeJS.Process, {
      stop: async (reason) => {
        calls.push(`stop ${reason}`);
      },
      fail: async (origin, error) => {
        calls.push(`fail ${origin} ${String(error)}`);
      },
    });
    return { target, calls };
  };

  it("SIGTERM and SIGINT stop; exceptions and rejections fail, every time they happen", () => {
    const { target, calls } = watched();
    target.emit("SIGTERM");
    target.emit("SIGINT");
    target.emit("uncaughtException", new Error("thrown"));
    target.emit("unhandledRejection", "rejected");
    target.emit("unhandledRejection", "again");
    expect(calls).toEqual([
      "stop SIGTERM",
      "stop SIGINT",
      "fail uncaughtException Error: thrown",
      "fail unhandledRejection rejected",
      "fail unhandledRejection again",
    ]);
  });
});
