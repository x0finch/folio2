import { describe, expect, it } from "vitest";
import { TABLE_BACKUP, TABLES } from "../src/schema/tables";

// Every table a user owns says whether a backup carries it; the type already demands it, this pins the data.
describe("backup classification", () => {
  it("covers exactly the owned tables", () => {
    const owned = Object.entries(TABLES)
      .filter(([, c]) => c.kind !== "unowned")
      .map(([table]) => table)
      .sort();
    expect(Object.keys(TABLE_BACKUP).sort()).toEqual(owned);
  });

  it("every exclusion says why", () => {
    for (const c of Object.values(TABLE_BACKUP)) {
      if ("excluded" in c) expect(c.excluded.length).toBeGreaterThan(0);
    }
  });
});
