import { beforeEach, describe, expect, it } from "vitest";
import { handleUpdatePrivacySettings } from "@/lib/server/settings/privacy";
import {
  handleGetValuationSettings,
  handleUpdateValuationSettings,
} from "@/lib/server/settings/valuation";
import { blockOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { freshUser, otherUser } from "../_kit/user";

describe("settings/valuation", () => {
  const USER = "h-set-valuation";

  beforeEach(async () => {
    blockOutbound();
    await freshUser(USER);
    await freshUser(otherUser(USER));
  });

  describe("updateValuationSettings", () => {
    it("set to source-first → reads back source-first", async () => {
      await call(USER, handleUpdateValuationSettings({ mode: "source-first" }));

      expect((await call(USER, handleGetValuationSettings())).valuationMode).toBe("source-first");
    });

    it("toggling twice → last write wins", async () => {
      await call(USER, handleUpdateValuationSettings({ mode: "source-first" }));
      await call(USER, handleUpdateValuationSettings({ mode: "self-first" }));

      expect((await call(USER, handleGetValuationSettings())).valuationMode).toBe("self-first");
    });

    it("changing mine doesn't affect others", async () => {
      await call(otherUser(USER), handleUpdateValuationSettings({ mode: "source-first" }));

      await call(USER, handleUpdateValuationSettings({ mode: "self-first" }));

      expect((await call(otherUser(USER), handleGetValuationSettings())).valuationMode).toBe(
        "source-first",
      );
    });
  });

  describe("updatePrivacySettings", () => {
    it("hide balances is saved and read back, on and off, leaving the valuation mode alone", async () => {
      await call(USER, handleUpdateValuationSettings({ mode: "source-first" }));

      await call(USER, handleUpdatePrivacySettings({ hideBalances: true }));
      expect(await call(USER, handleGetValuationSettings())).toMatchObject({
        hideBalances: true,
        valuationMode: "source-first",
      });

      await call(USER, handleUpdatePrivacySettings({ hideBalances: false }));
      expect((await call(USER, handleGetValuationSettings())).hideBalances).toBe(false);
    });
  });
});
