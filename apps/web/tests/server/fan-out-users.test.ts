import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { fanOutAllUsers, type UserSweep } from "@/lib/server/sync/round-start";

// Sweep fan-out: per-user rounds, serially and each user isolated. What each user queues is covered
// in sync/sweep.cases.ts; `sweepOne` is injected, so no database here.

const run = (userIds: string[], sweepOne: (userId: string) => Effect.Effect<UserSweep, Error>) =>
  Effect.runPromise(fanOutAllUsers(userIds, sweepOne)).then((result) => ({ result }));

describe("fanOutAllUsers", () => {
  it("users run serially, never overlapping", async () => {
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const fanOutOne = (userId: string) =>
      Effect.promise(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`start:${userId}`);
        // Yield so real concurrency would let other users slip in here.
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        events.push(`end:${userId}`);
        return { accounts: 1, jobs: 1 };
      });

    const { result } = await run(["u1", "u2", "u3"], fanOutOne);

    expect(maxInFlight).toBe(1);
    expect(events).toEqual(["start:u1", "end:u1", "start:u2", "end:u2", "start:u3", "end:u3"]);
    expect(result).toEqual({ users: 3, accounts: 3, failed: 0, jobs: 3 });
  });

  it("totals add up each user's accounts and jobs", async () => {
    const { result } = await run(["a", "b"], () => Effect.succeed({ accounts: 2, jobs: 3 }));
    expect(result).toEqual({ users: 2, accounts: 4, failed: 0, jobs: 6 });
  });

  // One user blowing up (a defect, not a typed failure) must not stop the users after them.
  it("a user defect -> the rest are still enqueued, nothing throws, one counted as failed", async () => {
    const seen: string[] = [];
    const { result } = await run(["a", "b", "c"], (userId) =>
      Effect.sync(() => {
        seen.push(userId);
        if (userId === "b") throw new TypeError("cannot read properties of undefined");
        return { accounts: 1, jobs: 1 };
      }),
    );

    expect(seen).toEqual(["a", "b", "c"]);
    expect(result).toEqual({ users: 3, accounts: 2, failed: 1, jobs: 2 });
  });

  it("empty list: zero calls", async () => {
    const { result } = await run([], () => Effect.succeed({ accounts: 0, jobs: 0 }));
    expect(result).toEqual({ users: 0, accounts: 0, failed: 0, jobs: 0 });
  });
});
