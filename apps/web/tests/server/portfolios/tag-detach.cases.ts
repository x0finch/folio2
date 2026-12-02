import { Exit } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { handleListAccountTags } from "@/lib/server/tags/account-tags";
import { handleDeleteTag } from "@/lib/server/tags/delete";
import { handleDetachTag } from "@/lib/server/tags/detach";
import { handleListTags } from "@/lib/server/tags/list";
import { db } from "../_kit/db";
import { blockOutbound } from "../_kit/outbound";
import { call, callExit, failureOf } from "../_kit/run";
import { freshUser, otherUser } from "../_kit/user";

describe("tags/detach", () => {
  const USER = "h-tags-detach";

  const seed = async (userId: string) => {
    const pf = await db(userId).portfolios.ensureDefault();
    const account = await db(userId).accounts.create({
      connectorId: "manual",
      label: "Alpha",
      creds: null,
    });
    await db(userId).portfolios.assignAccount(account.id, pf.id);
    const tag = await db(userId).tags.create({ portfolioId: pf.id, name: "Long-term" });
    const second = await db(userId).tags.create({ portfolioId: pf.id, name: "Short-term" });
    await db(userId).tags.attach(account.id, tag.id);
    await db(userId).tags.attach(account.id, second.id);
    return { pf, account, tag, second };
  };

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("detachTag", () => {
    it("detach -> association gone, the tag itself remains", async () => {
      const { account, tag } = await seed(USER);

      await call(USER, handleDetachTag({ accountId: account.id, tagId: tag.id }));

      const links = await call(USER, handleListAccountTags());
      expect(links.map((l) => l.tagId)).not.toContain(tag.id);
      expect((await call(USER, handleListTags())).map((t) => t.name).sort()).toEqual([
        "Long-term",
        "Short-term",
      ]);
    });

    it("detaching one leaves the other unaffected", async () => {
      const { account, tag, second } = await seed(USER);

      await call(USER, handleDetachTag({ accountId: account.id, tagId: tag.id }));

      expect(await call(USER, handleListAccountTags())).toEqual([
        expect.objectContaining({ accountId: account.id, tagId: second.id }),
      ]);
    });

    it("detaching a tag from someone else's account -> rejected, their association is untouched", async () => {
      const theirs = await seed(otherUser(USER));

      const exit = await callExit(
        USER,
        handleDetachTag({ accountId: theirs.account.id, tagId: theirs.tag.id }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(await call(otherUser(USER), handleListAccountTags())).toHaveLength(2);
    });
  });
});

describe("tags/delete", () => {
  const USER = "h-tags-delete";

  const seed = async (userId: string) => {
    const pf = await db(userId).portfolios.ensureDefault();
    const tag = await db(userId).tags.create({ portfolioId: pf.id, name: "Long-term" });
    return { pf, tag };
  };

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("deleteTag", () => {
    it("deleting a tag attached to two accounts -> tag gone, both accounts remain, just without the tag", async () => {
      const { pf, tag } = await seed(USER);
      const a = await db(USER).accounts.create({
        connectorId: "manual",
        label: "Alpha",
        creds: null,
      });
      const b = await db(USER).accounts.create({
        connectorId: "manual",
        label: "Beta",
        creds: null,
      });
      await db(USER).portfolios.assignAccount(a.id, pf.id);
      await db(USER).portfolios.assignAccount(b.id, pf.id);
      await db(USER).tags.attach(a.id, tag.id);
      await db(USER).tags.attach(b.id, tag.id);

      await call(USER, handleDeleteTag({ tagId: tag.id }));

      expect(await call(USER, handleListAccountTags())).toEqual([]);
      expect((await db(USER).accounts.list()).map((x) => x.label).sort()).toEqual([
        "Alpha",
        "Beta",
      ]);
    });

    it("deleting someone else's tagId -> NotFound, their tag loses nothing", async () => {
      const theirs = await seed(otherUser(USER));

      const exit = await callExit(USER, handleDeleteTag({ tagId: theirs.tag.id }));

      expect(failureOf(exit)?._tag).toBe("db/NotFound");
      expect((await call(otherUser(USER), handleListTags())).map((t) => t.name)).toEqual([
        "Long-term",
      ]);
    });
  });
});
