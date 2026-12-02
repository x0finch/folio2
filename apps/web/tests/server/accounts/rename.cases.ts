import { beforeEach, describe, expect, it } from "vitest";
import { handleListAccounts } from "@/lib/server/accounts/list";
import { handleRemoveAccount } from "@/lib/server/accounts/remove";
import { handleRenameAccount, RenameAccountInput } from "@/lib/server/accounts/rename";
import { countRows, db } from "../_kit/db";
import { fakeRegistry } from "../_kit/fakes";
import { blockOutbound } from "../_kit/outbound";
import { call, callExit, callWithRegistry, failureOf, readOverview } from "../_kit/run";
import { seedAccount, seedSnapshot } from "../_kit/seed";
import { freshUser, otherUser } from "../_kit/user";

describe("accounts/rename", () => {
  const USER = "h-acc-rename";

  const labels = async () => {
    const { registry } = await fakeRegistry();
    const rows = await callWithRegistry(USER, registry, handleListAccounts());
    return rows.map((r) => r.label);
  };

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("renameAccount", () => {
    it("rename → list shows the new name", async () => {
      const acc = await seedAccount(USER, "旧名", "bitcoin");

      await call(USER, handleRenameAccount({ accountId: acc.id, label: "新名" }));

      expect(await labels()).toEqual(["新名"]);
    });

    it("renaming someone else's account → NotFound, their name unchanged", async () => {
      const theirs = await seedAccount(otherUser(USER), "他们的", "bitcoin");

      const exit = await callExit(
        USER,
        handleRenameAccount({ accountId: theirs.id, label: "被我改了" }),
      );

      expect(failureOf(exit)?._tag).toBe("db/NotFound");
      expect((await db(otherUser(USER)).accounts.getById(theirs.id))?.label).toBe("他们的");
    });

    it("empty / whitespace name → schema rejects", () => {
      expect(RenameAccountInput.safeParse({ accountId: "a", label: "" }).success).toBe(false);
      expect(RenameAccountInput.safeParse({ accountId: "a", label: "  " }).success).toBe(false);
    });
  });
});

describe("accounts/remove", () => {
  const USER = "h-acc-remove";
  const BTC = "token-btc";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("removeAccount", () => {
    it("overview right after removal → total excludes it", async () => {
      const keep = await seedAccount(USER, "留着", "bitcoin");
      await seedSnapshot(USER, keep.id, Date.now(), [{ tokenId: BTC, amount: 1, usdValue: 100 }]);
      const gone = await seedAccount(USER, "删掉", "bitcoin");
      await seedSnapshot(USER, gone.id, Date.now(), [{ tokenId: BTC, amount: 1, usdValue: 900 }]);

      await call(USER, handleRemoveAccount({ accountId: gone.id }));

      expect((await readOverview(USER, {})).totalUsd).toBe(100);
    });

    it("removing someone else's account → NotFound, theirs remains", async () => {
      const theirs = await seedAccount(otherUser(USER), "他们的", "bitcoin");

      const exit = await callExit(USER, handleRemoveAccount({ accountId: theirs.id }));

      expect(failureOf(exit)?._tag).toBe("db/NotFound");
      expect(await countRows("accounts", otherUser(USER))).toBe(1);
    });
  });
});
