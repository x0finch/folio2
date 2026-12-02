import { beforeEach, describe, expect, it } from "vitest";
import { exportText, importText, storedBackup } from "../_kit/backup";
import { dbFor } from "../_kit/db-effect";
import { freshUser } from "../_kit/user";

describe("io/roundtrip", () => {
  // Core acceptance: a user's export, imported into another user, stores the same thing, value for value, through
  // the real wire path (export stream -> NDJSON text -> import reader). Ids differ; `storedBackup` compares by name.

  const SRC = "user-export-src";
  const DST = "user-import-dst";

  beforeEach(async () => {
    await freshUser(SRC);
    await freshUser(DST);
  });

  const BINANCE_KEY = "ABCDEFGH12345678";

  async function seedSource() {
    const src = dbFor(SRC);
    const home = await src.portfolios.ensureDefault();
    const trading = await src.portfolios.create({ name: "Trading", sortOrder: 1 });
    const wallet = await src.accounts.create({
      connectorId: "evm",
      platform: "evm:1",
      label: "Wallet",
      creds: JSON.stringify({ address: "0xabc" }),
    });
    const cash = await src.accounts.create({
      connectorId: "manual",
      platform: "manual",
      label: "Cash",
      creds: JSON.stringify({}),
    });
    const binance = await src.accounts.create({
      connectorId: "binance",
      platform: "binance",
      label: "Binance",
      creds: JSON.stringify({ apiKey: BINANCE_KEY, secret: "v1:sealed" }),
    });
    const old = await src.accounts.create({
      connectorId: "evm",
      platform: "evm:1",
      label: "Old",
      creds: JSON.stringify({ address: "0xold" }),
    });
    await src.accounts.setArchived(old.id, true);
    await src.portfolios.assignAccount(binance.id, trading.id);

    const cold = await src.tags.create({ portfolioId: home.id, name: "Cold", sortOrder: 1 });
    const cex = await src.tags.create({ portfolioId: trading.id, name: "CEX" });
    await src.tags.create({ portfolioId: trading.id, name: "Unused", sortOrder: 2 });
    await src.tags.attach(wallet.id, cold.id);
    await src.tags.attach(binance.id, cex.id);

    await src.tabPins.create({ kind: "tag", tagId: cold.id });
    await src.tabPins.create({ kind: "account", accountId: binance.id });
    await src.tabPins.create({ kind: "connector", connectorId: "evm" });
    await src.settings.update({ valuationMode: "source-first", hideBalances: true });

    const btc = await src.transfer.importToken(
      { symbol: "BTC", name: "Bitcoin", logo: "b.png", providerLogo: null, marketCapRank: 1 },
      [{ namer: "coingecko", localName: "issued:bitcoin" }],
    );
    const eth = await src.transfer.importToken({ symbol: "ETH", name: "Ethereum" }, [
      { namer: "coingecko", localName: "issued:ethereum" },
      { namer: "evm:1", localName: "contract:0xeee" },
    ]);
    const mine = await src.transfer.importToken({ symbol: "MINE", name: "My Coin" }, [
      { namer: "manual", localName: "custom:MINE" },
    ]);
    await src.snapshots.write(wallet.id, {
      takenAt: 1000,
      totalUsd: 100,
      balances: [
        { tokenId: btc, amount: 0.001, usdValue: 60, kind: "spot", platform: "evm:1" },
        { tokenId: eth, amount: 0.02, usdValue: 40, kind: "spot", platform: "evm:1" },
      ],
    });
    await src.snapshots.write(wallet.id, {
      takenAt: 2000,
      totalUsd: 150,
      note: [{ title: "Wallet note", content: "hi" }],
      balances: [
        {
          tokenId: btc,
          amount: 0.001,
          usdValue: 90,
          kind: "spot",
          platform: "evm:1",
          selfPrice: 90000,
          meta: { foo: "bar" },
          note: { title: "Locked", content: "x" },
        },
        { tokenId: eth, amount: 0.02, usdValue: 60, kind: "defi", platform: "evm:1" },
      ],
    });
    await src.snapshots.write(binance.id, {
      takenAt: 1500,
      totalUsd: 10,
      balances: [{ tokenId: eth, amount: 0.004, usdValue: 10, kind: "spot", platform: "binance" }],
    });
    await src.manual.recordActivity(cash.id, mine, {
      kind: "add",
      amount: 10,
      price: 5,
      occurredAt: 500,
      createdAt: 100,
    });
    await src.manual.recordActivity(cash.id, mine, {
      kind: "reduce",
      amount: 2,
      fee: 0.1,
      memo: "sold",
      occurredAt: 600,
      createdAt: 200,
    });
  }

  // The one intended difference: secrets never leave, and the masked semi key comes back as a placeholder to re-enter.
  const withCredsAsImported = (backup: Awaited<ReturnType<typeof storedBackup>>) => ({
    ...backup,
    accounts: backup.accounts.map((a) =>
      a.label === "Binance" ? { ...a, creds: JSON.stringify({ semi_apiKey: "ABCD…5678" }) } : a,
    ),
  });

  describe("export -> import roundtrip (v5)", () => {
    it("into a fresh user: every section stores the same values as the source", async () => {
      await seedSource();
      const out = await importText(DST, await exportText(SRC));

      expect(out).toEqual({
        kind: "ok",
        counts: {
          tokens: 3,
          portfolios: 2,
          accounts: 4,
          memberships: 4,
          tags: 3,
          accountTags: 2,
          snapshots: 3,
          activities: 2,
          tabPins: 3,
          settings: 1,
        },
        // Into an empty user, everything that landed is new.
        added: {
          tokens: 3,
          portfolios: 2,
          accounts: 4,
          memberships: 4,
          tags: 3,
          accountTags: 2,
          snapshots: 3,
          activities: 2,
          tabPins: 3,
          settings: 1,
        },
        unknown: 0,
      });
      const src = await storedBackup(SRC);
      expect(src.portfolios.map((p) => p.name)).toEqual(["Trading", `${SRC}'s`]);
      expect(await storedBackup(DST)).toEqual(withCredsAsImported(src));
    });

    it("the file holds no secret: neither the sealed secret nor the full semi key", async () => {
      await seedSource();
      const text = await exportText(SRC);
      expect(text).not.toContain("v1:sealed");
      expect(text).not.toContain(BINANCE_KEY);
    });

    it("idempotent: importing the same file three times stores what one import does, and says nothing was added", async () => {
      await seedSource();
      const file = await exportText(SRC);
      await importText(DST, file);
      const once = await storedBackup(DST);
      await importText(DST, file);
      const third = await importText(DST, file);
      expect(await storedBackup(DST)).toEqual(once);
      // Every record matched a row already here; memberships only land with accounts the import created.
      expect(third).toEqual({
        kind: "ok",
        counts: {
          tokens: 3,
          portfolios: 2,
          accounts: 4,
          memberships: 0,
          tags: 3,
          accountTags: 2,
          snapshots: 3,
          activities: 2,
          tabPins: 3,
          settings: 1,
        },
        added: {
          tokens: 0,
          portfolios: 0,
          accounts: 0,
          memberships: 0,
          tags: 0,
          accountTags: 0,
          snapshots: 0,
          activities: 0,
          tabPins: 0,
          settings: 0,
        },
        unknown: 0,
      });
    });

    it("into a user with data: matched rows keep their place, new ones land as in the file, settings stay", async () => {
      await seedSource();
      const dst = dbFor(DST);
      const home = await dst.portfolios.ensureDefault();
      const wallet = await dst.accounts.create({
        connectorId: "evm",
        platform: "evm:1",
        label: "Wallet",
        creds: JSON.stringify({ address: "0xabc" }),
      });
      const travel = await dst.portfolios.create({ name: "Travel" });
      await dst.portfolios.assignAccount(wallet.id, travel.id);
      await dst.tags.create({ portfolioId: home.id, name: "cold" });
      await dst.settings.update({ hideBalances: false });

      const out = await importText(DST, await exportText(SRC));
      const after = await storedBackup(DST);

      // Wallet, my default portfolio and "cold" matched; the rest is new.
      expect(out).toMatchObject({
        kind: "ok",
        counts: { accounts: 4, portfolios: 2, tags: 3 },
        added: { accounts: 3, portfolios: 1, tags: 2, settings: 0 },
      });

      // The file's default maps onto mine, which keeps its name; "Trading" is new.
      expect(after.portfolios.map((p) => [p.name, p.isDefault])).toEqual([
        ["Trading", false],
        ["Travel", false],
        [`${DST}'s`, true],
      ]);
      // My Wallet matched the file's and stays in Travel; its "Cold" link is skipped (different portfolio).
      // Accounts the import created land in the file's portfolios with the file's tags.
      expect(after.accounts.map((a) => [a.label, a.portfolio, a.tags])).toEqual([
        ["Binance", "Trading", ["CEX"]],
        ["Cash", `${DST}'s`, []],
        ["Old", `${DST}'s`, []],
        ["Wallet", "Travel", []],
      ]);
      // "Cold" matched my "cold" by name instead of becoming a twin.
      expect(after.tags.map((t) => `${t.portfolio}/${t.name}`)).toEqual([
        "Trading/CEX",
        "Trading/Unused",
        `${DST}'s/cold`,
      ]);
      expect(after.settings).toEqual({ valuationMode: "self-first", hideBalances: false });
      expect(after.snapshots).toEqual((await storedBackup(SRC)).snapshots);
    });

    describe("an import lands whole or not at all", () => {
      // Data the import would add to or merge with; the failed import must leave every row of it as it was.
      async function seedDestination() {
        const dst = dbFor(DST);
        const home = await dst.portfolios.ensureDefault();
        await dst.accounts.create({
          connectorId: "evm",
          platform: "evm:1",
          label: "Wallet",
          creds: JSON.stringify({ address: "0xabc" }),
        });
        await dst.tags.create({ portfolioId: home.id, name: "cold" });
        return { backup: await storedBackup(DST), version: await dst.dataVersion.get() };
      }

      // Inserts a record before the first of `type` and counts it in the end record, so only the record differs.
      const withLineBefore = (file: string, type: string, line: { type: string }) => {
        const lines = file.trimEnd().split("\n");
        const at = lines.findIndex((l) => (JSON.parse(l) as { type: string }).type === type);
        lines.splice(at, 0, JSON.stringify(line));
        const end = JSON.parse(lines.at(-1) ?? "") as { counts: Record<string, number> };
        end.counts[line.type] = (end.counts[line.type] ?? 0) + 1;
        lines[lines.length - 1] = JSON.stringify(end);
        return lines.join("\n");
      };

      /** Imports `file` into the seeded destination and expects the refusal, with every row left as it was. */
      async function expectRefused(file: string, message: string) {
        const before = await seedDestination();
        expect(await importText(DST, file)).toEqual({ kind: "rejected", message });
        expect(await storedBackup(DST)).toEqual(before.backup);
        expect(await dbFor(DST).dataVersion.get()).toBe(before.version);
      }

      it("a malformed record at the end: rejected with its line, and nothing from the file is stored", async () => {
        await seedSource();
        const file = await exportText(SRC);
        // The bad record lands just above the end record, as the file's last data line.
        const bad = { type: "settings", valuationMode: "nope", hideBalances: true };
        const line = file.trimEnd().split("\n").length;

        await expectRefused(
          withLineBefore(file, "end", bad),
          `line ${line} (settings): valuationMode: InvalidValue`,
        );
      });

      describe("a file cut short or damaged is refused, never imported in part", () => {
        const INCOMPLETE = "This backup is incomplete (it ends early)";

        it("cut at a record boundary: every line is valid, but the end record is missing", async () => {
          await seedSource();
          const lines = (await exportText(SRC)).split("\n");
          // Up to and including the first snapshot: a valid prefix of the file.
          const cut = lines.findIndex((l) => l.includes('"type":"snapshot"')) + 1;

          await expectRefused(`${lines.slice(0, cut).join("\n")}\n`, INCOMPLETE);
        });

        it("cut in the middle of a line, as the tester's two-thirds file was", async () => {
          await seedSource();
          const file = await exportText(SRC);

          await expectRefused(file.slice(0, Math.floor((file.length * 2) / 3)), INCOMPLETE);
        });

        it("an end record whose counts disagree with the records above it", async () => {
          await seedSource();
          const lines = (await exportText(SRC)).trimEnd().split("\n");
          // One snapshot dropped from the middle, the end record left as written.
          const snapshot = lines.findIndex((l) => l.includes('"type":"snapshot"'));
          lines.splice(snapshot, 1);

          await expectRefused(lines.join("\n"), INCOMPLETE);
        });

        it("one line in the middle that isn't JSON: refused with its line number", async () => {
          await seedSource();
          const lines = (await exportText(SRC)).trimEnd().split("\n");
          const snapshot = lines.findIndex((l) => l.includes('"type":"snapshot"'));
          lines[snapshot] = (lines[snapshot] ?? "").slice(0, 20);

          await expectRefused(
            lines.join("\n"),
            `line ${snapshot + 1}: not a valid record (not JSON)`,
          );
        });

        it("a record after the end record", async () => {
          await seedSource();
          const file = await exportText(SRC);
          const lines = file.trimEnd().split("\n").length;
          const extra = { type: "account", id: "x", connectorId: "manual", label: "Late" };

          await expectRefused(
            `${file}${JSON.stringify(extra)}\n`,
            `line ${lines + 1}: a record after the end record`,
          );
        });

        it("a v4 file has no end record: its last line cut mid-record is refused; cut at a boundary it can't be told apart", async () => {
          await seedSource();
          // As the v4 build wrote it: meta version 4, no end record.
          const lines = (await exportText(SRC))
            .replace('"version":5', '"version":4')
            .trimEnd()
            .split("\n")
            .slice(0, -1);
          const snapshot = lines.findIndex((l) => l.includes('"type":"snapshot"'));
          const upToSnapshot = lines.slice(0, snapshot + 1);

          await expectRefused(`${upToSnapshot.join("\n").slice(0, -10)}`, INCOMPLETE);
          expect(await importText(DST, `${upToSnapshot.join("\n")}\n`)).toMatchObject({
            kind: "ok",
            counts: { snapshots: 1 },
          });
        });
      });

      it("a database failure part-way: the records before it are rolled back too", async () => {
        await seedSource();
        const before = await seedDestination();
        const file = await exportText(SRC);
        const accountId = file.match(/"type":"account","id":"([^"]+)"/)?.[1];
        // Decodes, but the bigint column refuses a fractional millisecond.
        const broken = { type: "snapshot", accountId, takenAt: 1.5, totalUsd: 1, balances: [] };

        const out = await importText(DST, withLineBefore(file, "manualActivity", broken));

        expect(out).toMatchObject({ kind: "failed" });
        expect(await storedBackup(DST)).toEqual(before.backup);
        expect(await dbFor(DST).dataVersion.get()).toBe(before.version);
      });
    });

    it("a pin over the per-portfolio cap is skipped; one already pinned matches", async () => {
      await seedSource();
      const dst = dbFor(DST);
      const home = await dst.portfolios.ensureDefault();
      await dst.accounts.create({ connectorId: "evm", label: "Mine", creds: null });
      await dst.tabPins.create({ kind: "connector", connectorId: "evm" });
      for (const name of ["a", "b"]) {
        const t = await dst.tags.create({ portfolioId: home.id, name });
        await dst.tabPins.create({ kind: "tag", tagId: t.id });
      }

      const out = await importText(DST, await exportText(SRC));

      // Cold's pin would be a fourth in my default: skipped. evm matched; Binance's pin lands in Trading.
      expect(out).toMatchObject({ kind: "ok", counts: { tabPins: 2 } });
      expect((await storedBackup(DST)).tabPins.map((p) => p.target)).toEqual([
        "evm",
        "a",
        "b",
        "Binance",
      ]);
    });
  });
});
