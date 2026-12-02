import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScheduler, type TickLedger } from "@/lib/server/platform/scheduler";
import { SCHEDULES } from "@/lib/server/schedules/list";
import { cronOf, lastTickAt, nextTickAt, type ScheduleTiming } from "@/lib/server/schedules/ticks";

// The schedules are constants nothing else verifies, and the scheduler is what stands between a
// restart and a tick that fires twice or not at all. Fake timers throughout; the ledger is a Map.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);

type Schedule = ScheduleTiming;
const daily: Schedule = { name: "daily", hour: 23, minute: 0 };
const sweep: Schedule = { name: "sweep", minute: 30 };
const SCHEDULE_TIMINGS: readonly Schedule[] = [daily, sweep];

describe("the schedules", () => {
  it("the daily enqueue at 23:00 UTC, the sweep at half past every hour, dead-job pruning at 04:15", () => {
    expect(SCHEDULES.map((s) => [s.name, cronOf(s)])).toEqual([
      ["daily", "0 23 * * *"],
      ["sweep", "30 * * * *"],
      ["prune-dead-jobs", "15 4 * * *"],
    ]);
  });

  it("names are unique: a shared name would share one recorded tick", () => {
    expect(new Set(SCHEDULES.map((s) => s.name)).size).toBe(SCHEDULES.length);
  });

  it("no two fire in the same minute — a clash means two concurrent runs", () => {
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
    const all = SCHEDULES.flatMap(ticks);
    expect(new Set(all).size).toBe(all.length);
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
  let runs: { name: string; at: number }[];
  let failing: boolean;
  const run = async (schedule: Schedule) => {
    runs.push({ name: schedule.name, at: Date.now() });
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
    const scheduler = createScheduler(SCHEDULE_TIMINGS, ledger, run);
    await scheduler.start();
    expect(runs).toEqual([]);

    await vi.advanceTimersByTimeAsync(at("2026-03-01T11:30:00Z") - T0);
    expect(runs).toEqual([{ name: "sweep", at: at("2026-03-01T11:30:00Z") }]);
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
      const scheduler = createScheduler(SCHEDULE_TIMINGS, ledger, run);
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
    const scheduler = createScheduler(SCHEDULE_TIMINGS, ledger, run);
    await scheduler.start();

    expect(names().sort()).toEqual(["daily", "sweep"]);
    expect(ticks.get("daily")).toBe(lastTickAt(daily, T0));
    expect(ticks.get("sweep")).toBe(lastTickAt(sweep, T0));
    await scheduler.stop();
  });

  it("a schedule the database has never seen runs once at start", async () => {
    const { ledger, ticks } = memoryLedger();
    const scheduler = createScheduler(SCHEDULE_TIMINGS, ledger, run);
    await scheduler.start();

    expect(names().sort()).toEqual(["daily", "sweep"]);
    expect(ticks.size).toBe(2);
    await scheduler.stop();
  });

  it("a failed run is not recorded, and start-up is not broken by it; the retry records it once it succeeds", async () => {
    const { ledger, ticks } = memoryLedger({ sweep: lastTickAt(sweep, T0 - HOUR) });
    failing = true;
    const scheduler = createScheduler([sweep], ledger, run);
    await expect(scheduler.start()).resolves.toBeUndefined();
    expect(names()).toEqual(["sweep"]);
    expect(ticks.get("sweep")).toBe(lastTickAt(sweep, T0 - HOUR));

    failing = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names()).toEqual(["sweep", "sweep"]);
    expect(ticks.get("sweep")).toBe(lastTickAt(sweep, T0));

    // Back on the regular timer: the next run is the next tick, not another retry.
    await vi.advanceTimersByTimeAsync(at("2026-03-01T11:30:00Z") - Date.now() - 1);
    expect(names()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(names()).toHaveLength(3);
    expect(ticks.get("sweep")).toBe(at("2026-03-01T11:30:00Z"));
    await scheduler.stop();
  });

  it("a daily run failing at its tick retries at 1, 2, 4, 8 minutes, then every 10, not a day later", async () => {
    const tick = at("2026-03-01T23:00:00Z");
    const { ledger, ticks } = memoryLedger({ daily: lastTickAt(daily, T0) });
    const scheduler = createScheduler([daily], ledger, run);
    await scheduler.start();
    failing = true;
    await vi.advanceTimersByTimeAsync(tick - T0 + 60 * 60_000);

    const minutesAfterTick = runs.map((r) => (r.at - tick) / 60_000);
    expect(minutesAfterTick).toEqual([0, 1, 3, 7, 15, 25, 35, 45, 55]);
    expect(ticks.get("daily")).toBe(lastTickAt(daily, T0));

    failing = false;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ticks.get("daily")).toBe(tick);
    const settled = runs.length;
    await vi.advanceTimersByTimeAsync(12 * HOUR);
    expect(runs).toHaveLength(settled);
    await scheduler.stop();
  });

  it("retries never run past the next tick: a failing hourly run still fires on the hour mark", async () => {
    const { ledger } = memoryLedger({ sweep: lastTickAt(sweep, T0) });
    const scheduler = createScheduler([sweep], ledger, run);
    await scheduler.start();
    failing = true;
    await vi.advanceTimersByTimeAsync(at("2026-03-01T12:30:00Z") - T0);
    // 11:30 fails, retries to 12:25, then the 12:30 tick itself.
    const minutes = runs.map((r) => new Date(r.at).toISOString().slice(11, 16));
    expect(minutes).toEqual([
      "11:30",
      "11:31",
      "11:33",
      "11:37",
      "11:45",
      "11:55",
      "12:05",
      "12:15",
      "12:25",
      "12:30",
    ]);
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
