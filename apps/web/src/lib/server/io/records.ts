import type { BalanceKind } from "@folio/connectors-basic";
import { Schema, type SchemaIssue } from "effect";

// The backup file's records: one schema per record type, shared by the export builders and the import decoder.
// NDJSON, a meta line first, then sections in the order `sections.ts` declares (the importer is single-pass).

export const EXPORT_VERSION = 4;
/** v4 only adds sections, so a v3 file is a v4 file without them. Older files have no token rows. */
export const OLDEST_IMPORTABLE_VERSION = 3;

export const MetaRecord = Schema.Struct({
  type: Schema.Literal("meta"),
  version: Schema.Unknown,
  app: Schema.optional(Schema.String),
  exportedAt: Schema.optional(Schema.Number),
});

const Ref = Schema.Struct({ namer: Schema.String, localName: Schema.String });

// Price fields and TTLs aren't exported: market data can be refetched.
export const TokenRecord = Schema.Struct({
  type: Schema.Literal("token"),
  id: Schema.String,
  symbol: Schema.String,
  name: Schema.optional(Schema.String),
  logo: Schema.optional(Schema.String),
  providerLogo: Schema.optional(Schema.String),
  marketCapRank: Schema.optional(Schema.Number),
  refs: Schema.Array(Ref),
});

export const PortfolioRecord = Schema.Struct({
  type: Schema.Literal("portfolio"),
  id: Schema.String,
  name: Schema.String,
  isDefault: Schema.Boolean,
  sortOrder: Schema.Number,
  createdAt: Schema.Number,
});

// `creds` is `safeView`'s output: public as-is, semi masked, secret absent.
export const AccountRecord = Schema.Struct({
  type: Schema.Literal("account"),
  id: Schema.String,
  connectorId: Schema.String,
  platform: Schema.optional(Schema.String),
  label: Schema.String,
  archivedAt: Schema.optional(Schema.Number),
  creds: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

export const PortfolioMemberRecord = Schema.Struct({
  type: Schema.Literal("portfolioMember"),
  accountId: Schema.String,
  portfolioId: Schema.String,
});

export const TagRecord = Schema.Struct({
  type: Schema.Literal("tag"),
  id: Schema.String,
  portfolioId: Schema.String,
  name: Schema.String,
  sortOrder: Schema.Number,
  createdAt: Schema.Number,
});

export const AccountTagRecord = Schema.Struct({
  type: Schema.Literal("accountTag"),
  accountId: Schema.String,
  tagId: Schema.String,
});

const BALANCE_KINDS = [
  "spot",
  "defi",
  "perp_equity",
  "perp_position",
] as const satisfies readonly BalanceKind[];

const SnapshotBalance = Schema.Struct({
  // Optional because a balance whose token can't be mapped is dropped, not refused.
  tokenId: Schema.optional(Schema.String),
  amount: Schema.Number,
  usdValue: Schema.Number,
  kind: Schema.Literals(BALANCE_KINDS),
  selfPrice: Schema.optional(Schema.Number),
  platform: Schema.optional(Schema.String),
  meta: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  note: Schema.optional(Schema.Unknown),
});

export const SnapshotRecord = Schema.Struct({
  type: Schema.Literal("snapshot"),
  accountId: Schema.String,
  takenAt: Schema.Number,
  totalUsd: Schema.Number,
  note: Schema.optional(Schema.Array(Schema.Unknown)),
  balances: Schema.Array(SnapshotBalance),
});

export const ManualActivityRecord = Schema.Struct({
  type: Schema.Literal("manualActivity"),
  accountId: Schema.String,
  tokenId: Schema.optional(Schema.String),
  kind: Schema.Literals(["add", "reduce", "set"]),
  amount: Schema.Number,
  price: Schema.optional(Schema.Number),
  fee: Schema.optional(Schema.Number),
  occurredAt: Schema.Number,
  memo: Schema.optional(Schema.String),
  // Same-occurredAt rows fold in createdAt order, so it travels with the row.
  createdAt: Schema.optional(Schema.Number),
});

export const TabPinRecord = Schema.Struct({
  type: Schema.Literal("tabPin"),
  kind: Schema.Literals(["connector", "tag", "account"]),
  tagId: Schema.optional(Schema.String),
  accountId: Schema.optional(Schema.String),
  connectorId: Schema.optional(Schema.String),
  sortOrder: Schema.Number,
});

export const SettingsRecord = Schema.Struct({
  type: Schema.Literal("settings"),
  valuationMode: Schema.Literals(["self-first", "source-first"]),
  hideBalances: Schema.Boolean,
});

export const metaRecord = (exportedAt: number): typeof MetaRecord.Type => ({
  type: "meta",
  version: EXPORT_VERSION,
  app: "folio",
  exportedAt,
});

function parseJson(json: string | null): unknown {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export const tokenRecord = (t: {
  id: string;
  symbol: string;
  name: string;
  logo: string | null;
  providerLogo: string | null;
  marketCapRank: number | null;
  refs: { namer: string; localName: string }[];
}): typeof TokenRecord.Type => ({
  type: "token",
  id: t.id,
  symbol: t.symbol,
  name: t.name,
  logo: t.logo ?? undefined,
  providerLogo: t.providerLogo ?? undefined,
  marketCapRank: t.marketCapRank ?? undefined,
  refs: t.refs,
});

export const accountRecord = (
  a: {
    id: string;
    connectorId: string;
    platform: string | null;
    label: string;
    archivedAt: number | null;
  },
  safeCreds: Record<string, string>,
): typeof AccountRecord.Type => ({
  type: "account",
  id: a.id,
  connectorId: a.connectorId,
  platform: a.platform ?? undefined,
  label: a.label,
  archivedAt: a.archivedAt ?? undefined,
  creds: safeCreds,
});

export const snapshotRecord = (
  s: { accountId: string; takenAt: number; totalUsd: number; note: string | null },
  balances: readonly {
    tokenId: string | null;
    amount: number;
    usdValue: number;
    kind: string;
    selfPrice: number | null;
    platform: string | null;
    metaJson: string | null;
    note: string | null;
  }[],
): typeof SnapshotRecord.Type => {
  const note = parseJson(s.note);
  return {
    type: "snapshot",
    accountId: s.accountId,
    takenAt: s.takenAt,
    totalUsd: s.totalUsd,
    note: Array.isArray(note) ? note : undefined,
    balances: balances.map((b) => ({
      tokenId: b.tokenId ?? undefined,
      amount: b.amount,
      usdValue: b.usdValue,
      kind: b.kind as BalanceKind,
      selfPrice: b.selfPrice ?? undefined,
      platform: b.platform ?? undefined,
      meta: parseJson(b.metaJson) as Record<string, unknown> | undefined,
      note: parseJson(b.note),
    })),
  };
};

export const manualActivityRecord = (a: {
  accountId: string;
  tokenId: string | null;
  kind: "add" | "reduce" | "set";
  amount: number;
  price: number | null;
  fee: number | null;
  occurredAt: number;
  memo: string | null;
  createdAt: number;
}): typeof ManualActivityRecord.Type => ({
  type: "manualActivity",
  accountId: a.accountId,
  tokenId: a.tokenId ?? undefined,
  kind: a.kind,
  amount: a.amount,
  price: a.price ?? undefined,
  fee: a.fee ?? undefined,
  occurredAt: a.occurredAt,
  memo: a.memo ?? undefined,
  createdAt: a.createdAt,
});

export const ndjsonLine = (record: unknown): string => `${JSON.stringify(record)}\n`;

/** One NDJSON line -> object; blank or non-object lines are skipped, as they always were. */
export function parseImportLine(line: string): Record<string, unknown> | null {
  const s = line.trim();
  if (!s) return null;
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Paths and issue kinds only, never values: a backup holds addresses and balances. */
export const describeIssue = (issue: SchemaIssue.Issue): string =>
  issuesOf(issue, [])
    .map(({ path, tag }) => `${path.map(String).join(".") || "<root>"}: ${tag}`)
    .join("; ");

const issuesOf = (
  issue: SchemaIssue.Issue,
  path: readonly PropertyKey[],
): { readonly path: readonly PropertyKey[]; readonly tag: string }[] => {
  switch (issue._tag) {
    case "Pointer":
      return issuesOf(issue.issue, [...path, ...issue.path]);
    case "Filter":
    case "Encoding":
      return issuesOf(issue.issue, path);
    case "Composite":
      return issue.issues.flatMap((inner) => issuesOf(inner, path));
    // A value matching none of a set of literals carries no inner issues.
    case "AnyOf":
      return issue.issues.length > 0
        ? issue.issues.flatMap((inner) => issuesOf(inner, path))
        : [{ path, tag: "InvalidValue" }];
    default:
      return [{ path, tag: issue._tag }];
  }
};
