import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import expected from "../../fixtures/export-v3.imported.json";
import { importText } from "../_kit/backup";
import { dbFor } from "../_kit/db-effect";
import { freshUser } from "../_kit/user";

describe("io/import-v3", () => {
  // A v3 file (`../../fixtures/export-v3.ndjson`, written by the last v3 build and frozen since) and what that build's
  // importer stored from it (`export-v3.imported.json`). Today's importer must store exactly the same.

  const USER = "imp-v3";
  const file = readFileSync(new URL("../../fixtures/export-v3.ndjson", import.meta.url), "utf8");

  beforeEach(() => freshUser(USER));

  const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

  async function stored() {
    const db = dbFor(USER);
    const tokens = await db.transfer.listTokensForExport();
    const symbol = new Map(tokens.map((t) => [t.id, t.symbol]));
    const accounts = await db.accounts.list();
    const label = new Map(accounts.map((a) => [a.id, a.label]));
    const creds = new Map((await db.accounts.listRawCreds()).map((c) => [c.id, c.creds]));
    const snapshots = [];
    for (const a of accounts) {
      const page = await db.snapshots.listPage(a.id, 1000);
      const balances = await db.snapshots.balancesFor(page.map((s) => s.id));
      for (const s of page) {
        snapshots.push({
          account: a.label,
          takenAt: s.takenAt,
          totalUsd: s.totalUsd,
          note: s.note,
          balances: balances
            .filter((b) => b.snapshotId === s.id)
            .map(({ id: _i, snapshotId: _s, tokenId, ...b }) => ({
              token: symbol.get(tokenId),
              ...b,
            }))
            .sort((x, y) => byText(String(x.token), String(y.token))),
        });
      }
    }
    return {
      tokens: tokens.map(({ id: _id, ...t }) => t).sort((x, y) => byText(x.symbol, y.symbol)),
      accounts: accounts
        .map((a) => ({
          label: a.label,
          connectorId: a.connectorId,
          platform: a.platform,
          archived: a.archivedAt !== null,
          creds: creds.get(a.id),
        }))
        .sort((x, y) => byText(x.label, y.label)),
      portfolios: (await db.portfolios.list()).map((p) => ({
        name: p.name,
        isDefault: p.isDefault,
      })),
      snapshots: snapshots.sort((x, y) => byText(x.account, y.account) || x.takenAt - y.takenAt),
      activities: (await db.manual.listAllActivity()).map(
        ({ id: _id, accountId, tokenId, ...a }) => ({
          account: label.get(accountId),
          token: symbol.get(tokenId ?? ""),
          ...a,
        }),
      ),
    };
  }

  describe("importing a v3 file", () => {
    it("stores what the v3 importer stored, and the counts it reported", async () => {
      const out = await importText(USER, file);
      expect(out).toMatchObject({
        kind: "ok",
        counts: { tokens: 3, accounts: 4, snapshots: 3, activities: 2, portfolios: 0, tags: 0 },
      });
      expect(await stored()).toEqual(expected);
    });

    it("a second import stores nothing more", async () => {
      await importText(USER, file);
      await importText(USER, file);
      expect(await stored()).toEqual(expected);
    });
  });
});
