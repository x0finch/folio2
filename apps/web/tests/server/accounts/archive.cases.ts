import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildAccountValueHistory } from "@/lib/core/history";
import { handleArchiveAccount } from "@/lib/server/accounts/archive";
import { handleGetAccountHistory } from "@/lib/server/accounts/history";
import { handleGetManualAccount } from "@/lib/server/manual-tokens/get-account";
import { handleRemoveManualToken } from "@/lib/server/manual-tokens/remove";
import { db } from "../_kit/db";
import { blockOutbound } from "../_kit/outbound";
import { call, callExit, failureOf } from "../_kit/run";
import { seedAccount, seedManualAccount } from "../_kit/seed";
import { freshUser } from "../_kit/user";

describe("accounts/archive", () => {
  const USER = "h-acc-archive";

  const snapshotCount = async (accountId: string) =>
    (await db(USER).snapshots.listByAccount(accountId)).length;

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
  });

  describe("archiveAccount", () => {
    it("archiving a manual account with no tokens left → no sealing snapshot", async () => {
      // An empty snapshot would read as "never synced" yet add a row of history.
      const acc = await seedManualAccount(USER, "手记", {
        symbol: "BTC",
        unitPrice: 100,
        amount: 2,
      });
      const { tokens } = await call(USER, handleGetManualAccount({ accountId: acc.id }));
      await call(USER, handleRemoveManualToken({ accountId: acc.id, tokenId: tokens[0].id }));

      await call(USER, handleArchiveAccount({ accountId: acc.id, archived: true }));

      expect(await snapshotCount(acc.id)).toBe(0);
      expect((await db(USER).accounts.getById(acc.id))?.archivedAt).not.toBeNull();
    });

    it("archiving or unarchiving an unknown id → NotFound", async () => {
      for (const archived of [true, false]) {
        const exit = await callExit(USER, handleArchiveAccount({ accountId: "nope", archived }));
        expect(failureOf(exit)?._tag).toBe("db/NotFound");
      }
    });

    it("unarchive → active again, archivedAt cleared", async () => {
      const acc = await seedAccount(USER, "甲", "bitcoin");
      await call(USER, handleArchiveAccount({ accountId: acc.id, archived: true }));

      await call(USER, handleArchiveAccount({ accountId: acc.id, archived: false }));

      expect((await db(USER).accounts.getById(acc.id))?.archivedAt).toBeNull();
    });

    it("unarchive while its portfolio has since taken the same wallet → refused naming it, stays archived", async () => {
      // Two active accounts on one wallet would count its money twice.
      const wallet = (label: string, address: string) =>
        db(USER).accounts.create({ connectorId: "evm", label, creds: JSON.stringify({ address }) });
      const old = await wallet("Old", "0xabc0000000000000000000000000000000000001");
      await call(USER, handleArchiveAccount({ accountId: old.id, archived: true }));
      await wallet("New", "0xABC0000000000000000000000000000000000001");

      const exit = await callExit(
        USER,
        handleArchiveAccount({ accountId: old.id, archived: false }),
      );

      expect(failureOf(exit)).toMatchObject({
        _tag: "db/InvalidInput",
        code: "duplicateAccount",
        params: { name: "New" },
      });
      expect((await db(USER).accounts.getById(old.id))?.archivedAt).not.toBeNull();
    });

    it("archiving an already-archived account → no second sealing snapshot", async () => {
      // Two would add a duplicate point to the curve at the archive moment.
      const acc = await seedManualAccount(USER, "手记", {
        symbol: "BTC",
        unitPrice: 100,
        amount: 2,
      });
      await call(USER, handleArchiveAccount({ accountId: acc.id, archived: true }));
      expect(await snapshotCount(acc.id)).toBe(1);
      const sealedAt = (await db(USER).accounts.getById(acc.id))?.archivedAt;

      vi.spyOn(Date, "now").mockReturnValue((sealedAt ?? 0) + 60_000);
      try {
        await call(USER, handleArchiveAccount({ accountId: acc.id, archived: true }));
      } finally {
        vi.restoreAllMocks();
      }

      expect(await snapshotCount(acc.id)).toBe(1);
      // The "Sealed <date>" label must not move to the second click.
      expect((await db(USER).accounts.getById(acc.id))?.archivedAt).toBe(sealedAt);
    });

    it("archived manual account → curve ends at the seal, no live point appended", async () => {
      const acc = await seedManualAccount(USER, "手记", {
        symbol: "BTC",
        unitPrice: 100,
        amount: 2,
      });
      await call(USER, handleArchiveAccount({ accountId: acc.id, archived: true }));
      const archivedAt = (await db(USER).accounts.getById(acc.id))?.archivedAt;

      const raw = await call(
        USER,
        handleGetAccountHistory({ accountId: acc.id, connectorId: "manual" }),
      );

      // Curves are built client-side; "no live point" shows in the raw data as `live: null`.
      expect(raw.live).toBeNull();
      const series = buildAccountValueHistory(raw.rows, raw.live);
      expect(series.length).toBeGreaterThan(0);
      expect(series.at(-1)?.t).toBeLessThanOrEqual(archivedAt ?? 0);
    });
  });
});
