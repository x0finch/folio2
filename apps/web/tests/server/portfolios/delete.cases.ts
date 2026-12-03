import { beforeEach, describe, expect, it } from "vitest";
import { handleDeletePortfolio, handlePlanDeletePortfolio } from "@/lib/server/portfolios/delete";
import { handleListPortfolios } from "@/lib/server/portfolios/list";
import { db } from "../_kit/db";
import { blockOutbound } from "../_kit/outbound";
import { call, callExit, failureOf } from "../_kit/run";
import { freshUser, otherUser } from "../_kit/user";

describe("portfolios/delete", () => {
  const USER = "h-pfs-delete";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("deletePortfolio", () => {
    it("deleting an empty one → gone from the list", async () => {
      await db(USER).portfolios.ensureDefault();
      const pf = await db(USER).portfolios.create({ name: "空的" });

      await call(USER, handleDeletePortfolio({ portfolioId: pf.id }));

      const out = await call(USER, handleListPortfolios());
      expect(out.portfolios.map((p) => p.id)).not.toContain(pf.id);
    });

    it("deleting one with members → accounts fall back to the default portfolio", async () => {
      const def = await db(USER).portfolios.ensureDefault();
      const pf = await db(USER).portfolios.create({ name: "有人的" });
      const acc = await db(USER).accounts.create({
        connectorId: "manual",
        label: "甲",
        creds: null,
      });
      await db(USER).portfolios.assignAccount(acc.id, pf.id);

      await call(USER, handleDeletePortfolio({ portfolioId: pf.id }));

      expect((await db(USER).accounts.list()).map((a) => a.id)).toContain(acc.id);
      const links = await db(USER).portfolios.listMemberships();
      expect(links.find((l) => l.accountId === acc.id)?.portfolioId).toBe(def.id);
    });

    describe("the default already holds the same wallet (allowed in two portfolios)", () => {
      const ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

      const seedTwins = async () => {
        await db(USER).portfolios.ensureDefault();
        const b = await db(USER).portfolios.create({ name: "B" });
        const wallet = (label: string, address: string) =>
          db(USER).accounts.create({
            connectorId: "evm",
            label,
            creds: JSON.stringify({ address }),
          });
        const vitalik = await wallet("Vitalik", ADDRESS);
        // Another letter case is the same wallet.
        const again = await wallet("Vitalik again", ADDRESS.toLowerCase());
        const other = await wallet("Other", "0x0000000000000000000000000000000000000001");
        await db(USER).portfolios.assignAccount(again.id, b.id);
        await db(USER).portfolios.assignAccount(other.id, b.id);
        return { b, vitalik, again, other };
      };
      const active = async () =>
        (await db(USER).accounts.list())
          .filter((a) => a.archivedAt == null)
          .map((a) => a.label)
          .sort();

      it("the plan names it and the default; deleting without a choice is refused and changes nothing", async () => {
        const { b } = await seedTwins();

        expect(await call(USER, handlePlanDeletePortfolio({ portfolioId: b.id }))).toEqual({
          defaultName: `${USER}'s`,
          twins: [{ id: expect.any(String), label: "Vitalik again", twinOf: "Vitalik" }],
        });
        const exit = await callExit(USER, handleDeletePortfolio({ portfolioId: b.id }));

        expect(failureOf(exit)?._tag).toBe("db/InvalidInput");
        expect((await call(USER, handleListPortfolios())).portfolios.map((p) => p.name)).toContain(
          "B",
        );
        expect(await active()).toEqual(["Other", "Vitalik", "Vitalik again"]);
      });

      it("archive: the twin is archived, the rest moves to the default, no wallet counted twice", async () => {
        const { b, again } = await seedTwins();

        await call(USER, handleDeletePortfolio({ portfolioId: b.id, twins: "archive" }));

        expect(await active()).toEqual(["Other", "Vitalik"]);
        expect(
          (await db(USER).accounts.list()).find((a) => a.id === again.id)?.archivedAt,
        ).not.toBeNull();
      });

      it("delete: the twin is deleted with the portfolio", async () => {
        const { b, again } = await seedTwins();

        await call(USER, handleDeletePortfolio({ portfolioId: b.id, twins: "delete" }));

        expect((await db(USER).accounts.list()).map((a) => a.id)).not.toContain(again.id);
        expect(await active()).toEqual(["Other", "Vitalik"]);
      });
    });

    it("deleting the default → rejected with a message, default remains", async () => {
      // A stale tab can still send this request, so it's a typed failure, not a defect.
      const def = await db(USER).portfolios.ensureDefault();

      const exit = await callExit(USER, handleDeletePortfolio({ portfolioId: def.id }));

      const failure = failureOf(exit);
      expect(failure?._tag).toBe("db/InvalidInput");
      expect(failure?.message).toContain("default portfolio cannot be deleted");
      expect((await call(USER, handleListPortfolios())).defaultId).toBe(def.id);
    });

    it("unknown id → NotFound, same as not-yours", async () => {
      await db(USER).portfolios.ensureDefault();

      const exit = await callExit(USER, handleDeletePortfolio({ portfolioId: "没有这个" }));

      expect(failureOf(exit)?._tag).toBe("db/NotFound");
    });

    it("deleting someone else's portfolio → theirs remains", async () => {
      await db(USER).portfolios.ensureDefault();
      const theirs = await db(otherUser(USER)).portfolios.create({ name: "他们的" });
      const theirAccount = await db(otherUser(USER)).accounts.create({
        connectorId: "manual",
        label: "乙",
        creds: null,
      });
      await db(otherUser(USER)).portfolios.assignAccount(theirAccount.id, theirs.id);

      const exit = await callExit(USER, handleDeletePortfolio({ portfolioId: theirs.id }));

      expect(failureOf(exit)?._tag).toBe("db/NotFound");
      const out = await call(otherUser(USER), handleListPortfolios());
      expect(out.portfolios.map((p) => p.id)).toContain(theirs.id);
      const links = await db(otherUser(USER)).portfolios.listMemberships();
      expect(links.find((l) => l.accountId === theirAccount.id)?.portfolioId).toBe(theirs.id);
    });
  });
});
