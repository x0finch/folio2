import { beforeEach, describe, expect, it } from "vitest";
import { importText } from "../_kit/backup";
import { dbFor } from "../_kit/db-effect";
import { freshUser } from "../_kit/user";

describe("io/import-records", () => {
  // Record-level import rules: the version gate, decoding errors, id remapping and credential rebuilding.

  const USER = "import-records";
  beforeEach(() => freshUser(USER));

  const ndjson = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join("\n");
  const META = { type: "meta", version: 4, app: "folio", exportedAt: 1 };

  describe("version gate", () => {
    it("anything without a backup header is not a backup: empty, an image, plain text, other JSON, records without meta", async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
      const inputs: (string | Uint8Array<ArrayBuffer>)[] = [
        "",
        "\n\n",
        png,
        "Dear diary,\ntoday I bought some bitcoin.\n",
        JSON.stringify({ name: "my-app", version: "1.0.0" }, null, 2),
        ndjson({ type: "meta", version: 5, app: "other-app" }),
        ndjson({ type: "account", id: "a", connectorId: "manual", label: "M" }),
      ];
      for (const input of inputs) {
        expect(await importText(USER, input)).toEqual({
          kind: "rejected",
          message: "This is not a Folio backup file",
        });
      }
      expect(await dbFor(USER).accounts.list()).toEqual([]);
    });

    it("v2 and older are too old; a future version is unsupported; v3 to v5 are read", async () => {
      expect(await importText(USER, ndjson({ type: "meta", version: 2 }))).toEqual({
        kind: "rejected",
        message:
          "export file too old (v2); this version reads v3 to v5; re-export with a newer version",
      });
      expect(await importText(USER, ndjson({ type: "meta", version: 6 }))).toEqual({
        kind: "rejected",
        message: "unsupported export version: 6 (expected v3 to v5)",
      });
      expect(await importText(USER, ndjson({ type: "meta", version: "4" }))).toMatchObject({
        kind: "rejected",
      });
      for (const version of [3, 4]) {
        expect(await importText(USER, ndjson({ type: "meta", version }))).toMatchObject({
          kind: "ok",
        });
      }
      expect(
        await importText(USER, ndjson({ type: "meta", version: 5 }, { type: "end", counts: {} })),
      ).toMatchObject({ kind: "ok" });
    });
  });

  describe("invalid records", () => {
    it("rejected with the line, the section, each path and issue kind, and never a value from the file", async () => {
      const out = await importText(
        USER,
        ndjson(
          META,
          { type: "account", id: "a", connectorId: "evm", label: "W", creds: { address: "0xabc" } },
          {
            type: "snapshot",
            accountId: "a",
            takenAt: "0xsecret-ish",
            totalUsd: 1,
            balances: [{ tokenId: "t", amount: 1, usdValue: 1, kind: "vault" }],
          },
        ),
      );
      expect(out).toEqual({
        kind: "rejected",
        message: "line 3 is damaged: a snapshot record has a field of the wrong kind (takenAt)",
      });
      // The file is checked whole before anything is written: the valid account before the bad line isn't stored.
      expect(await dbFor(USER).accounts.list()).toEqual([]);
    });

    it("a line that isn't a JSON object is refused with its line number, at any version, never echoed", async () => {
      const account = { type: "account", id: "a", connectorId: "manual", label: "M" };
      for (const bad of ['{"type":"account","id":"0xsecret', '"a string"', "[1,2]"]) {
        const file = `${ndjson(META, account)}\n${bad}\n${ndjson(account)}\n`;
        expect(await importText(USER, file)).toEqual({
          kind: "rejected",
          message: "line 3 is damaged: it isn't a record Folio can read",
        });
      }
      expect(await dbFor(USER).accounts.list()).toEqual([]);
    });

    it("records of an unknown type are skipped, counted, and the rest imports", async () => {
      const out = await importText(
        USER,
        ndjson(
          { type: "meta", version: 5 },
          { type: "group", id: "g" },
          { type: "account", id: "a", connectorId: "manual", label: "M" },
          { type: "group", id: "h" },
          { type: "end", counts: { group: 2, account: 1 } },
        ),
      );
      expect(out).toMatchObject({ kind: "ok", counts: { accounts: 1 }, unknown: 2 });
      expect((await dbFor(USER).accounts.list()).map((a) => a.label)).toEqual(["M"]);
    });
  });

  describe("references and credentials", () => {
    it("ids are remapped; a balance or activity whose token isn't in the file is dropped", async () => {
      const out = await importText(
        USER,
        ndjson(
          META,
          { type: "token", id: "old-t", symbol: "BTC", refs: [] },
          { type: "account", id: "old-a", connectorId: "manual", label: "M" },
          {
            type: "snapshot",
            accountId: "old-a",
            takenAt: 1000,
            totalUsd: 100,
            balances: [
              { tokenId: "old-t", amount: 1, usdValue: 100, kind: "spot" },
              { tokenId: "ghost", amount: 5, usdValue: 5, kind: "spot" },
            ],
          },
          {
            type: "manualActivity",
            accountId: "old-a",
            tokenId: "old-t",
            kind: "add",
            amount: 2,
            occurredAt: 1,
          },
          {
            type: "manualActivity",
            accountId: "old-a",
            tokenId: "ghost",
            kind: "add",
            amount: 9,
            occurredAt: 1,
          },
          {
            type: "manualActivity",
            accountId: "ghost",
            tokenId: "old-t",
            kind: "add",
            amount: 9,
            occurredAt: 1,
          },
        ),
      );
      expect(out).toMatchObject({ kind: "ok", counts: { tokens: 1, snapshots: 1, activities: 1 } });
      const [token] = await dbFor(USER).transfer.listTokensForExport();
      expect(token).toMatchObject({ symbol: "BTC", name: "BTC" }); // no name: the symbol stands in
      const [latest] = await dbFor(USER).snapshots.latest();
      expect(latest?.balances.map((b) => [b.tokenId, b.amount])).toEqual([[token?.id, 1]]);
      expect((await dbFor(USER).manual.listAllActivity()).map((a) => a.amount)).toEqual([2]);
    });

    it("creds: public kept, the masked semi key stored as a placeholder, anything else dropped", async () => {
      await importText(
        USER,
        ndjson(
          META,
          {
            type: "account",
            id: "b",
            connectorId: "binance",
            label: "B",
            creds: { apiKey: "ABCD…5678", secret: "x" },
          },
          {
            type: "account",
            id: "w",
            connectorId: "evm",
            label: "W",
            creds: { address: "0xabc", other: "y" },
          },
        ),
      );
      const creds = Object.fromEntries(
        (await dbFor(USER).accounts.listRawCreds()).map((c) => [
          c.id,
          JSON.parse(c.creds ?? "null"),
        ]),
      );
      const byLabel = Object.fromEntries(
        (await dbFor(USER).accounts.list()).map((a) => [a.label, creds[a.id]]),
      );
      expect(byLabel).toEqual({ B: { semi_apiKey: "ABCD…5678" }, W: { address: "0xabc" } });
    });
  });
});
