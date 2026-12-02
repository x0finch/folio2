import { beforeEach, describe, expect, it } from "vitest";
import { SNAPSHOT_PAGE } from "@/lib/server/io/sections";
import { exportRecords } from "../_kit/backup";
import { sql } from "../_kit/database";
import { freshUser } from "../_kit/user";

describe("io/export-stream", () => {
  // Pagination boundaries of the export stream's snapshot section, where a page could be fetched twice, skipped or
  // duplicated: 0, exactly one page, one page plus one, and two accounts paged one after the other.

  const USER = "user-export-stream";

  const resetUser = () => freshUser(USER);

  // Insert rows directly, bypassing writeSnapshot: only "N snapshot rows" matters here. Every other snapshot shares
  // its takenAt with the previous one, so the cursor's id tie-break is exercised at page edges too.
  async function seedSnapshots(count: number, account = "acc-export"): Promise<void> {
    if (count === 0) return;
    await sql(
      "INSERT INTO accounts (id, user_id, connector_id, label, created_at) VALUES (?, ?, ?, ?, ?)",
      account,
      USER,
      "evm",
      account,
      Date.now(),
    );
    await sql(
      "INSERT INTO snapshots (id, account_id, taken_at, total_usd) SELECT ? || '-snap-' || i, ?, ?::bigint + i / 2, i FROM generate_series(0, ?::int - 1) AS i",
      account,
      account,
      1_700_000_000_000,
      count,
    );
  }

  const exportLines = () => exportRecords(USER);
  const snapshotKey = (s: Record<string, unknown>) => `${s.accountId}/${s.takenAt}/${s.totalUsd}`;

  beforeEach(resetUser);

  it("an account whose stored creds can't be read still exports, without creds", async () => {
    for (const [id, creds] of [
      ["acc-broken", "{not json"],
      ["acc-fine", '{"address":"0xabc"}'],
    ]) {
      await sql(
        "INSERT INTO accounts (id, user_id, connector_id, label, enc_credentials, created_at) VALUES (?, ?, 'evm', ?, ?, ?)",
        id,
        USER,
        id,
        creds,
        1_700_000_000_000,
      );
    }

    const accounts = (await exportLines()).filter((l) => l.type === "account");

    expect(accounts.map((a) => [a.label, a.creds]).sort()).toEqual([
      ["acc-broken", {}],
      ["acc-fine", { address: "0xabc" }],
    ]);
  });

  describe("export stream pagination boundaries", () => {
    it("empty DB -- only the meta and end rows, no throw or hang on an empty first page", async () => {
      const lines = await exportLines();
      expect(lines.map((l) => l.type)).toEqual(["meta", "end"]);
      expect(lines[1]).toEqual({ type: "end", counts: {} });
    });

    it("exactly one page (needs one extra request to learn it ended)", async () => {
      await seedSnapshots(SNAPSHOT_PAGE);
      const snaps = (await exportLines()).filter((l) => l.type === "snapshot");
      expect(snaps).toHaveLength(SNAPSHOT_PAGE);
      // No duplicates: a boundary row twice is the typical paging bug. Export rows carry no id.
      expect(new Set(snaps.map(snapshotKey)).size).toBe(SNAPSHOT_PAGE);
    });

    it("one page plus one: all present, the short last page loses nothing", async () => {
      await seedSnapshots(SNAPSHOT_PAGE + 1);
      const snaps = (await exportLines()).filter((l) => l.type === "snapshot");
      expect(snaps).toHaveLength(SNAPSHOT_PAGE + 1);
      expect(new Set(snaps.map(snapshotKey)).size).toBe(SNAPSHOT_PAGE + 1);
    });

    it("two accounts: each is paged from its own start", async () => {
      await seedSnapshots(SNAPSHOT_PAGE + 3, "acc-a");
      await seedSnapshots(2, "acc-b");
      const lines = await exportLines();
      const snaps = lines.filter((l) => l.type === "snapshot");
      expect(new Set(snaps.map(snapshotKey)).size).toBe(SNAPSHOT_PAGE + 5);
      // The last line counts every record above it, pages of both accounts included.
      expect(lines.at(-1)).toEqual({
        type: "end",
        counts: { account: 2, snapshot: SNAPSHOT_PAGE + 5 },
      });
    });
  });
});
