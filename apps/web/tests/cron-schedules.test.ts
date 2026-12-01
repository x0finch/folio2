import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cronOf,
  lastTickAt,
  nextTickAt,
  SCHEDULES,
  type Schedule,
} from "@/lib/server/entry/schedules";
import { createScheduler, type TickLedger } from "@/lib/server/platform/scheduler";

// The schedules are constants nothing else verifies, and the scheduler is what stands between a
// restart and a tick that fires twice or not at all. Fake timers throughout; the ledger is a Map.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);

const daily = SCHEDULES.find((s) => s.name === "daily") as Schedule;
const sweep = SCHEDULES.find((s) => s.name === "sweep") as Schedule;

describe("the two schedules", () => {
  it("exactly two: the daily enqueue at 23:00 UTC and the sweep at half past every hour", () => {
    expect(SCHEDULES.map(cronOf)).toEqual(["0 23 * * *", "30 * * * *"]);
  });

  it("they never fire in the same minute — a clash means two concurrent enqueues", () => {
    const day = at("2026-03-01T00:00:00Z");
    const ticks = (schedule: Schedule) => {
      const out: number[] = [];
      for (let t = nextTickAt(schedule, day - 1); t < day + DAY; t = nextTickAt(schedule, t)) {
        out.push(t);
      }
      return out;
    };
    expect(ticks(daily)).toHaveLength(1);
    // Hourly: the 24h PnL segmentation takes its cut points from the sweep's snapshots.
    expect(ticks(sweep)).toHaveLength(24);
    expect(ticks(daily).filter((t) => ticks(sweep).includes(t))).toEqual([]);
  });

  it("ticks are UTC wall-clock times, whatever the date", () => {
    expect(lastTickAt(daily, at("2026-07-04T22:59:59Z"))).toBe(at("2026-07-03T23:00:00Z"));
    expect(lastTickAt(daily, at("2026-07-04T23:00:00Z"))).toBe(at("2026-07-04T23:00:00Z"));
    expect(nextTickAt(daily, at("2026-07-04T23:00:00Z"))).toBe(at("2026-07-05T23:00:00Z"));
    expect(lastTickAt(sweep, at("2026-12-31T23:29:59Z"))).toBe(at("2026-12-31T22:30:00Z"));
    expect(nextTickAt(sweep, at("2026-12-31T23:30:00Z"))).toBe(at("2027-01-01T00:30:00Z"));
  });
});

const memoryLedger = (initial: Record<string, number> = {}) => {
  const ticks = new Map(Object.entries(initial));
  const ledger: TickLedger = {
    lastTick: async (schedule) => ticks.get(schedule) ?? null,
    advance: async (schedule, tick) => {
      if ((ticks.get(schedule) ?? Number.NEGATIVE_INFINITY) >= tick) return false;
      ticks.set(schedule, tick);
      return true;
    },
  };
  return { ledger, ticks };
};

describe("scheduler", () => {
  const T0 = at("2026-03-01T10:45:00Z");
  let runs: { name: string; cron: string; at: number }[];
  let failing: boolean;
  const run = async (schedule: Schedule, cron: string) => {
    runs.push({ name: schedule.name, cron, at: Date.now() });
    if (failing) throw new Error("enqueue failed");
  };
  const names = () => runs.map((r) => r.name);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    runs = [];
    failing = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires each schedule at its tick and records it", async () => {
    const { ledger, ticks } = memoryLedger({
      daily: lastTickAt(daily, T0),
      sweep: lastTickAt(sweep, T0),
    });
    const scheduler = createScheduler(SCHEDULES, ledger, run);
    await scheduler.start();
    expect(runs).toEqual([]);

    await vi.advanceTimersByTimeAsync(at("2026-03-01T11:30:00Z") - T0);
    expect(runs).toEqual([{ name: "sweep", cron: "30 * * * *", at: at("2026-03-01T11:30:00Z") }]);
    expect(ticks.get("sweep")).toBe(at("2026-03-01T11:30:00Z"));

    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(names().filter((n) => n === "daily")).toHaveLength(1);
    expect(names().filter((n) => n === "sweep")).toHaveLength(13);
    await scheduler.stop();
  });

  it("a restart inside the same tick does not fire it again", async () => {
    const { ledger } = memoryLedger({
      daily: lastTickAt(daily, T0),
      sweep: lastTickAt(sweep, T0),
    });
    for (let restart = 0; restart < 3; restart++) {
      const scheduler = createScheduler(SCHEDULES, ledger, run);
      await scheduler.start();
      await scheduler.stop();
    }
    expect(runs).toEqual([]);
  });

  it("ticks that fell while the process was down collapse into one catch-up run at start", async () => {
    const { ledger, ticks } = memoryLedger({
      daily: lastTickAt(daily, T0 - 3 * DAY),
      sweep: lastTickAt(sweep, T0 - 5 * HOUR),
    });
    const scheduler = createScheduler(SCHEDULES, ledger, run);
    await scheduler.start();

    expect(names().sort()).toEqual(["daily", "sweep"]);
    expect(ticks.get("daily")).toBe(lastTickAt(daily, T0));
    expect(ticks.get("sweep")).toBe(lastTickAt(sweep, T0));
    await scheduler.stop();
  });

  it("a schedule the database has never seen runs once at start", async () => {
    const { ledger, ticks } = memoryLedger();
    const scheduler = createScheduler(SCHEDULES, ledger, run);
    await scheduler.start();

    expect(names().sort()).toEqual(["daily", "sweep"]);
    expect(ticks.size).toBe(2);
    await scheduler.stop();
  });

  it("a failed run is not recorded: the next check runs it again, and start-up is not broken by it", async () => {
    const { ledger, ticks } = memoryLedger({ sweep: lastTickAt(sweep, T0 - HOUR) });
    failing = true;
    const scheduler = createScheduler([sweep], ledger, run);
    await expect(scheduler.start()).resolves.toBeUndefined();
    expect(names()).toEqual(["sweep"]);
    expect(ticks.get("sweep")).toBe(lastTickAt(sweep, T0 - HOUR));

    failing = false;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(names()).toEqual(["sweep", "sweep"]);
    expect(ticks.get("sweep")).toBe(at("2026-03-01T11:30:00Z"));
    await scheduler.stop();
  });

  it("stop: no timer fires afterwards, and a run in flight is waited for", async () => {
    const { ledger } = memoryLedger({ sweep: lastTickAt(sweep, T0 - HOUR) });
    let finish = () => {};
    let finished = false;
    const slow = () =>
      new Promise<void>((resolve) => {
        finish = () => {
          finished = true;
          resolve();
        };
      });
    const scheduler = createScheduler([sweep], ledger, slow);
    void scheduler.start();
    await vi.advanceTimersByTimeAsync(0);

    let stopped = false;
    const stopping = scheduler.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(finished).toBe(true);

    const { ledger: quiet } = memoryLedger({ sweep: lastTickAt(sweep, T0) });
    const second = createScheduler([sweep], quiet, run);
    await second.start();
    await second.stop();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(runs).toEqual([]);
  });
});
