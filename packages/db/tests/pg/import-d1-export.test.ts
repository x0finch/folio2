import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { user } from "../../src/pg/schema/auth";
import fixture from "../fixtures/d1-export.json";
import { importDump, readDump, type TransferDump, type TransferHandles } from "../transfer-dump";
import { db, forDomain, rows } from "./harness";
import { rebuildDailyTotals } from "./seed";

// The path production data takes: a user's export written by the D1 build (`../fixtures/d1-export.json`, pinned to that build by tests/export-fixture.test.ts) imported here. What comes back out of the export ops must be the file, value for value.

const USER = "import-d1-user";
const OTHER = "import-d1-other";
const dump = fixture as TransferDump;

const handles = (userId: string): TransferHandles => ({
  transfer: forDomain((d) => d.transfer)(userId),
  accounts: forDomain((d) => d.accounts)(userId),
  snapshots: forDomain((d) => d.snapshots)(userId),
  manual: forDomain((d) => d.manual)(userId),
});

beforeEach(async () => {
  for (const id of [USER, OTHER]) {
    await db.delete(user).where(eq(user.id, id));
    await db.insert(user).values({
      id,
      name: id,
      email: `${id}@example.com`,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
});

describe("importing a D1 export", () => {
  it("into an empty user: everything is created and reads back identical to the file", async () => {
    const h = handles(USER);
    expect(await importDump(h, dump)).toEqual({
      accounts: dump.accounts.length,
      snapshots: dump.snapshots.length,
      activities: dump.activities.length,
    });
    expect(await readDump(h)).toEqual(dump);
  });

  it("a second import of the same file creates nothing", async () => {
    const h = handles(USER);
    await importDump(h, dump);
    expect(await importDump(h, dump)).toEqual({ accounts: 0, snapshots: 0, activities: 0 });
    expect(await readDump(h)).toEqual(dump);
  });

  it("derived data is rebuilt on the way in: the daily rollup matches the imported snapshots", async () => {
    await importDump(handles(USER), dump);
    const rollup = () =>
      rows(sql`select * from account_daily_totals order by account_id collate "C", day`);
    const maintained = await rollup();
    expect(maintained).toHaveLength(dump.snapshots.length - 1); // two of them share an account and a day
    await rebuildDailyTotals();
    expect(await rollup()).toEqual(maintained);
  });

  it("another user importing the same file gets their own copy", async () => {
    await importDump(handles(USER), dump);
    await importDump(handles(OTHER), dump);
    expect(await readDump(handles(OTHER))).toEqual(dump);
    expect(await readDump(handles(USER))).toEqual(dump);
  });
});
