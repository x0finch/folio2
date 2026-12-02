import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  AccountRecord,
  accountRecord,
  EXPORT_VERSION,
  ManualActivityRecord,
  MetaRecord,
  manualActivityRecord,
  metaRecord,
  ndjsonLine,
  parseImportLine,
  SnapshotRecord,
  snapshotRecord,
  TokenRecord,
  tokenRecord,
} from "@/lib/server/io/records";

// Redaction is safeView's job (covered in creds.test); this checks record shapes, and that what the builders
// write is what the import decoder reads.

const line = (rec: unknown) => JSON.parse(ndjsonLine(rec)); // round-trip through JSON: undefined fields disappear

describe("metaRecord", () => {
  // Which versions the importer accepts is pinned against the real import in server/import-records.
  it("first line: decodes as the meta header, keeps exportedAt and stamps the current version", () => {
    const meta = Schema.decodeUnknownSync(MetaRecord)(line(metaRecord(1700000000000)));
    expect(meta).toMatchObject({ type: "meta", app: "folio", exportedAt: 1700000000000 });
    expect(meta.version).toBe(EXPORT_VERSION);
  });
});

describe("tokenRecord", () => {
  it("ref nested inside; null fields omitted after serialization", () => {
    const rec = tokenRecord({
      id: "tk1",
      symbol: "USDC",
      name: "USD Coin",
      logo: "u.png",
      providerLogo: null,
      marketCapRank: 7,
      refs: [{ namer: "coingecko", localName: "issued:usd-coin" }],
    });
    expect(rec).toMatchObject({ type: "token", id: "tk1", symbol: "USDC", name: "USD Coin" });
    expect(rec.refs).toEqual([{ namer: "coingecko", localName: "issued:usd-coin" }]);
    const parsed = line(rec);
    expect(parsed.logo).toBe("u.png");
    expect(parsed.marketCapRank).toBe(7);
    expect(parsed).not.toHaveProperty("providerLogo"); // null → omitted
  });
});

describe("accountRecord", () => {
  it("emits a platform field (not network); creds as-is", () => {
    const rec = accountRecord(
      { id: "m", connectorId: "manual", platform: "manual", label: "M", archivedAt: null },
      { symbol: "BTC", amount: "0.5", usdValue: "32000" },
    );
    expect(rec).toMatchObject({
      type: "account",
      id: "m",
      connectorId: "manual",
      platform: "manual",
    });
    expect(rec.creds).toEqual({ symbol: "BTC", amount: "0.5", usdValue: "32000" });
    const parsed = line(rec);
    expect(parsed).not.toHaveProperty("network"); // v2's network field is gone
    expect(parsed).not.toHaveProperty("data");
    expect(parsed).not.toHaveProperty("archivedAt"); // absent on active accounts
  });

  it("platform null → omitted; archivedAt set → included (archived state preserved)", () => {
    expect(
      line(
        accountRecord(
          { id: "a", connectorId: "evm", platform: null, label: "W", archivedAt: null },
          {},
        ),
      ),
    ).not.toHaveProperty("platform");
    expect(
      line(
        accountRecord(
          { id: "a", connectorId: "evm", platform: null, label: "W", archivedAt: 123 },
          {},
        ),
      ).archivedAt,
    ).toBe(123);
  });
});

describe("snapshotRecord", () => {
  it("balances keyed by tokenId (no symbol), metaJson parsed, selfPrice included", () => {
    const rec = snapshotRecord({ accountId: "a1", takenAt: 1000, totalUsd: 50, note: null }, [
      {
        tokenId: "tk-eth",
        amount: 1,
        usdValue: 50,
        kind: "spot",
        selfPrice: 2500,
        platform: "evm:1",
        metaJson: '{"chain":"ethereum"}',
        note: null,
      },
    ]);
    expect(rec).toMatchObject({ type: "snapshot", accountId: "a1", takenAt: 1000, totalUsd: 50 });
    expect(rec.balances[0]).toMatchObject({
      tokenId: "tk-eth",
      amount: 1,
      usdValue: 50,
      kind: "spot",
      selfPrice: 2500,
      platform: "evm:1",
      meta: { chain: "ethereum" },
    });
    expect(line(rec).balances[0]).not.toHaveProperty("symbol");
  });

  it("account-level note parsed back from JSON", () => {
    const rec = snapshotRecord(
      { accountId: "a", takenAt: 1, totalUsd: 0, note: JSON.stringify([{ title: "Unconfirmed" }]) },
      [],
    );
    expect(rec.note).toEqual([{ title: "Unconfirmed" }]);
  });
});

describe("manualActivityRecord", () => {
  it("flat record, createdAt kept, null fields omitted", () => {
    const rec = manualActivityRecord({
      accountId: "a",
      tokenId: "tk",
      kind: "add",
      amount: 1,
      price: 60000,
      fee: null,
      occurredAt: 1000,
      memo: null,
      createdAt: 5,
    });
    expect(rec).toMatchObject({
      type: "manualActivity",
      accountId: "a",
      tokenId: "tk",
      kind: "add",
      amount: 1,
      price: 60000,
      occurredAt: 1000,
      createdAt: 5,
    });
    const parsed = line(rec);
    expect(parsed).not.toHaveProperty("fee");
    expect(parsed).not.toHaveProperty("memo");
  });
});

describe("builders and decoder share one schema", () => {
  const decodes = (schema: Schema.Top, rec: unknown) =>
    Schema.decodeUnknownSync(schema as Schema.Codec<unknown>)(JSON.parse(ndjsonLine(rec)));

  it("every built record decodes after a trip through NDJSON", () => {
    const token = tokenRecord({
      id: "t",
      symbol: "BTC",
      name: "Bitcoin",
      logo: null,
      providerLogo: null,
      marketCapRank: null,
      refs: [{ namer: "coingecko", localName: "issued:bitcoin" }],
    });
    const account = accountRecord(
      { id: "a", connectorId: "evm", platform: null, label: "W", archivedAt: 5 },
      { address: "0x1" },
    );
    const snapshot = snapshotRecord({ accountId: "a", takenAt: 1, totalUsd: 2, note: "not json" }, [
      {
        tokenId: "t",
        amount: 1,
        usdValue: 2,
        kind: "perp_position",
        selfPrice: null,
        platform: null,
        metaJson: '{"coin":"BTC"}',
        note: null,
      },
    ]);
    const activity = manualActivityRecord({
      accountId: "a",
      tokenId: null,
      kind: "set",
      amount: 1,
      price: null,
      fee: null,
      occurredAt: 1,
      memo: null,
      createdAt: 1,
    });
    expect(decodes(TokenRecord, token)).toEqual(line(token));
    expect(decodes(AccountRecord, account)).toEqual(line(account));
    expect(decodes(SnapshotRecord, snapshot)).toEqual(line(snapshot));
    expect(decodes(ManualActivityRecord, activity)).toEqual(line(activity));
  });
});

describe("parseImportLine", () => {
  it("parses a JSON object line; blanks/garbage -> null", () => {
    expect(parseImportLine('{"type":"meta"}')).toEqual({ type: "meta" });
    expect(parseImportLine("  ")).toBeNull();
    expect(parseImportLine("not json")).toBeNull();
    expect(parseImportLine("123")).toBeNull();
  });
});
