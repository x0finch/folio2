import { beforeEach, describe, expect, it } from "vitest";
import { handleListAccountTags } from "@/lib/server/tags/account-tags";
import { handleListTags } from "@/lib/server/tags/list";
import { db } from "../_kit/db";
import { blockOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { freshUser, otherUser } from "../_kit/user";

describe("tags/list", () => {
  const USER = "h-tags-list";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("listTags", () => {
    it("someone else's tags don't appear in my list", async () => {
      const mine = await db(USER).portfolios.ensureDefault();
      const theirs = await db(otherUser(USER)).portfolios.ensureDefault();
      await db(USER).tags.create({ portfolioId: mine.id, name: "Mine" });
      await db(otherUser(USER)).tags.create({ portfolioId: theirs.id, name: "Theirs" });

      const tags = await call(USER, handleListTags());

      expect(tags.map((t) => t.name)).toEqual(["Mine"]);
    });

    it("the tag's portfolio is deleted -> no dangling tag returned", async () => {
      const pf = await db(USER).portfolios.create({ name: "To be deleted" });
      await db(USER).tags.create({ portfolioId: pf.id, name: "Goes with it" });
      await db(USER).portfolios.remove(pf.id);

      expect(await call(USER, handleListTags())).toEqual([]);
    });
  });
});

describe("tags/account-tags", () => {
  const USER = "h-tags-links";

  const seed = async (userId: string) => {
    const pf = await db(userId).portfolios.ensureDefault();
    const account = await db(userId).accounts.create({
      connectorId: "manual",
      label: "Alpha",
      creds: null,
    });
    await db(userId).portfolios.assignAccount(account.id, pf.id);
    const one = await db(userId).tags.create({ portfolioId: pf.id, name: "Long-term" });
    const two = await db(userId).tags.create({ portfolioId: pf.id, name: "Short-term" });
    return { pf, account, one, two };
  };

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("listAccountTags", () => {
    it("someone else's associations don't appear in my list", async () => {
      const theirs = await seed(otherUser(USER));
      await db(otherUser(USER)).tags.attach(theirs.account.id, theirs.one.id);
      await seed(USER);

      expect(await call(USER, handleListAccountTags())).toEqual([]);
    });
  });
});
