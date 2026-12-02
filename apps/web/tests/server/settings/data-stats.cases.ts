import { beforeEach, describe, expect, it } from "vitest";
import { handleGetDataStats } from "@/lib/server/settings/data-stats";
import { handleGetDataVersion } from "@/lib/server/settings/data-version";
import { db } from "../_kit/db";
import { blockOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { seedAccount } from "../_kit/seed";
import { freshUser, otherUser } from "../_kit/user";

describe("settings/data-stats", () => {
  const USER = "h-set-stats";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("getDataStats", () => {
    it("with an account → hasData true", async () => {
      await seedAccount(USER, "甲");

      expect(await call(USER, handleGetDataStats())).toEqual({ hasData: true });
    });

    it("only archived accounts → still hasData: it answers 'would an import collide', not 'is this a new user'", async () => {
      // Archived data still exists and a merge import still collides with it. For "is this a new
      // user", add a separate op rather than changing this one.
      const acc = await seedAccount(USER, "甲");
      await db(USER).accounts.setArchived(acc.id, true);

      expect(await call(USER, handleGetDataStats())).toEqual({ hasData: true });
    });

    it("another user has data, I don't → false for me", async () => {
      await seedAccount(otherUser(USER), "他们的");

      expect(await call(USER, handleGetDataStats())).toEqual({ hasData: false });
    });
  });
});

// The browser polls this one number to decide whether to refetch; DB triggers bump it (coverage of
// those lives in @folio/db), this pins the server-fn side.
describe("settings/data-version", () => {
  const USER = "h-set-dv";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  it("changes after a write; stable on re-read", async () => {
    const before = (await call(USER, handleGetDataVersion())).version;
    const acc = await seedAccount(USER, "甲");
    const afterCreate = (await call(USER, handleGetDataVersion())).version;
    expect(afterCreate).toBeGreaterThan(before);

    await db(USER).accounts.rename(acc.id, "乙");
    const afterRename = (await call(USER, handleGetDataVersion())).version;
    expect(afterRename).toBe(afterCreate + 1);
    expect((await call(USER, handleGetDataVersion())).version).toBe(afterRename);
  });

  it("other users' writes don't bump mine", async () => {
    await seedAccount(otherUser(USER), "他们的");
    expect(await call(USER, handleGetDataVersion())).toEqual({ version: 0 });
  });
});
