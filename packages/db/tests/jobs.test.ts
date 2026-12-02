import { beforeEach, describe, expect, it } from "vitest";
import { jobs, scheduleTicks } from "../src/schema";
import { db, forGlobal } from "./harness";

// The job ledger's claim is what makes a job run once: these run the real statements, including two claimers at once.

const store = forGlobal((g) => g.jobs)();
const schedules = forGlobal((g) => g.schedules)();

const LEASE = 90_000;

beforeEach(async () => {
  await db.delete(jobs);
  await db.delete(scheduleTicks);
});

describe("job store", () => {
  it("claims the earliest due job, counts the attempt and pushes it out by the lease", async () => {
    await store.add([
      { body: "late", runAt: 2_000 },
      { body: "early", runAt: 1_000 },
      { body: "future", runAt: 9_000 },
    ]);

    const first = await store.claimNext(5_000, LEASE);
    expect(first).toMatchObject({ body: "early", attempts: 1 });
    const second = await store.claimNext(5_000, LEASE);
    expect(second).toMatchObject({ body: "late", attempts: 1 });
    // Both leases hold and the third is not due yet.
    expect(await store.claimNext(5_000, LEASE)).toBeNull();
    expect(await store.nextRunAt()).toBe(9_000);
  });

  it("same due time: the lower id goes first", async () => {
    await store.add([
      { body: "a", runAt: 1_000 },
      { body: "b", runAt: 1_000 },
    ]);
    expect((await store.claimNext(1_000, LEASE))?.body).toBe("a");
    expect((await store.claimNext(1_000, LEASE))?.body).toBe("b");
  });

  it("a claim whose lease ran out is claimed again with the next attempt number", async () => {
    await store.add([{ body: "x", runAt: 0 }]);
    expect((await store.claimNext(0, LEASE))?.attempts).toBe(1);
    expect(await store.claimNext(LEASE - 1, LEASE)).toBeNull();
    expect((await store.claimNext(LEASE, LEASE))?.attempts).toBe(2);
  });

  it("extendLease keeps a claimed job out of reach until the new time, attempts untouched", async () => {
    await store.add([{ body: "long", runAt: 0 }]);
    const long = await store.claimNext(0, LEASE);
    await store.extendLease(long!.id, 5 * LEASE);

    expect(await store.claimNext(5 * LEASE - 1, LEASE)).toBeNull();
    expect(await store.nextRunAt()).toBe(5 * LEASE);
    expect(await store.claimNext(5 * LEASE, LEASE)).toMatchObject({ id: long!.id, attempts: 2 });
  });

  it("two claimers at once never get the same job", async () => {
    await store.add(Array.from({ length: 8 }, (_, i) => ({ body: `j${i}`, runAt: 0 })));
    const claimed = await Promise.all(
      Array.from({ length: 8 }, () => store.claimNext(1_000, LEASE)),
    );
    const bodies = claimed.map((job) => job?.body).filter((body) => body !== undefined);
    expect(new Set(bodies).size).toBe(bodies.length);
    // Whatever a concurrent claimer skipped is still there for the next pass, never lost.
    const rest: string[] = [];
    for (let job = await store.claimNext(1_000, LEASE); job; ) {
      rest.push(job.body);
      job = await store.claimNext(1_000, LEASE);
    }
    expect([...bodies, ...rest].sort()).toEqual(Array.from({ length: 8 }, (_, i) => `j${i}`));
  });

  it("done deletes; retryAt reschedules with the error; bury keeps the row but out of reach", async () => {
    await store.add([
      { body: "ok", runAt: 0 },
      { body: "again", runAt: 0 },
      { body: "dead", runAt: 0 },
    ]);
    const ok = await store.claimNext(0, LEASE);
    const again = await store.claimNext(0, LEASE);
    const dead = await store.claimNext(0, LEASE);
    await store.done(ok!.id);
    await store.retryAt(again!.id, 500, "x".repeat(600));
    await store.bury(dead!.id, 700, "gave up");

    expect(await store.counts()).toEqual({ pending: 1, dead: 1 });
    expect(await store.nextRunAt()).toBe(500);
    const retried = await store.claimNext(500, LEASE);
    expect(retried).toMatchObject({ id: again!.id, attempts: 2 });
    expect(await store.claimNext(10 * LEASE, LEASE)).toMatchObject({ id: again!.id });
    const rows = await db.select().from(jobs);
    expect(rows.find((r) => r.id === again!.id)?.lastError).toHaveLength(500);
    expect(rows.find((r) => r.id === dead!.id)).toMatchObject({
      deadAt: 700,
      lastError: "gave up",
    });
  });

  it("release hands the job back due now, without the attempt it never ran", async () => {
    await store.add([{ body: "x", runAt: 0 }]);
    const claimed = await store.claimNext(0, LEASE);
    await store.release(claimed!.id, 10);
    expect(await store.claimNext(10, LEASE)).toMatchObject({ id: claimed!.id, attempts: 1 });
  });

  it("pruneDead removes only dead jobs older than the cut-off", async () => {
    await store.add([
      { body: "old", runAt: 0 },
      { body: "recent", runAt: 0 },
      { body: "pending", runAt: 0 },
    ]);
    const old = await store.claimNext(0, LEASE);
    const recent = await store.claimNext(0, LEASE);
    await store.bury(old!.id, 100, "e");
    await store.bury(recent!.id, 900, "e");
    await store.pruneDead(500);
    expect(await store.counts()).toEqual({ pending: 1, dead: 1 });
  });

  it("an empty ledger: nothing to claim, no next run, zero counts", async () => {
    await store.add([]);
    expect(await store.claimNext(1, LEASE)).toBeNull();
    expect(await store.nextRunAt()).toBeNull();
    expect(await store.counts()).toEqual({ pending: 0, dead: 0 });
  });
});

describe("schedule ticks", () => {
  it("advance records a tick once and never moves backwards", async () => {
    expect(await schedules.lastTick("sweep")).toBeNull();
    expect(await schedules.advance("sweep", 1_000)).toBe(true);
    expect(await schedules.advance("sweep", 1_000)).toBe(false);
    expect(await schedules.advance("sweep", 500)).toBe(false);
    expect(await schedules.lastTick("sweep")).toBe(1_000);
    expect(await schedules.advance("sweep", 2_000)).toBe(true);
    // Schedules are independent.
    expect(await schedules.lastTick("daily")).toBeNull();
  });
});
