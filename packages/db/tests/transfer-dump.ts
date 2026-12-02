import type { Note } from "@folio/connectors-basic";
import type { Effect } from "effect";
import type { Database } from "../src/database";

// A user's data as the export endpoints read it, with ids replaced by stable names: the shape of the committed
// fixture (`fixtures/export-v1.json`, the oldest deployments' export, frozen), which is the path their data takes.

type Ops<S> = {
  [K in keyof S]: S[K] extends (...args: infer P) => Effect.Effect<infer A, infer _E, infer _R>
    ? (...args: P) => Promise<A>
    : never;
};

type Domains = Database["Service"];

export interface TransferHandles {
  transfer: Ops<Domains["transfer"]>;
  accounts: Ops<Domains["accounts"]>;
  snapshots: Ops<Domains["snapshots"]>;
  manual: Ops<Domains["manual"]>;
}

export interface TransferDump {
  tokens: {
    id: string;
    symbol: string;
    name: string;
    logo: string | null;
    providerLogo: string | null;
    marketCapRank: number | null;
    refs: { namer: string; localName: string }[];
  }[];
  accounts: {
    id: string;
    connectorId: string;
    platform: string | null;
    label: string;
    archivedAt: number | null;
    creds: string | null;
  }[];
  snapshots: {
    accountId: string;
    takenAt: number;
    totalUsd: number;
    note: string | null;
    balances: {
      tokenId: string;
      amount: number;
      usdValue: number;
      kind: string;
      selfPrice: number | null;
      platform: string | null;
      metaJson: string | null;
      note: string | null;
    }[];
  }[];
  activities: {
    accountId: string;
    tokenId: string | null;
    kind: "add" | "reduce" | "set";
    amount: number;
    price: number | null;
    fee: number | null;
    occurredAt: number;
    memo: string | null;
    createdAt: number;
  }[];
}

const EXPORT_PAGE = 50;

// Code-unit order: the same on every machine, unlike `localeCompare`.
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const named = (prefix: string, ids: readonly string[]): Map<string, string> =>
  new Map(ids.map((id, i) => [id, `${prefix}-${i}`]));

export async function readDump(h: TransferHandles): Promise<TransferDump> {
  const tokens = (await h.transfer.listTokensForExport()).sort(
    (a, b) => byText(a.symbol, b.symbol) || byText(a.name, b.name),
  );
  const tokenNames = named(
    "token",
    tokens.map((t) => t.id),
  );

  const creds = new Map((await h.accounts.listRawCreds()).map((c) => [c.id, c.creds]));
  const accounts = (await h.accounts.list()).sort((a, b) => byText(a.label, b.label));
  const accountNames = named(
    "account",
    accounts.map((a) => a.id),
  );
  const nameOf = (names: Map<string, string>, id: string): string =>
    names.get(id) ?? `unknown:${id}`;

  const snapshots: TransferDump["snapshots"] = [];
  for (const account of accounts) {
    let page = await h.snapshots.listPage(account.id, EXPORT_PAGE);
    for (
      ;
      page.length > 0;
      page = await h.snapshots.listPage(account.id, EXPORT_PAGE, page.at(-1))
    ) {
      const balances = await h.snapshots.balancesFor(page.map((s) => s.id));
      for (const s of page) {
        snapshots.push({
          accountId: nameOf(accountNames, s.accountId),
          takenAt: s.takenAt,
          totalUsd: s.totalUsd,
          note: s.note,
          balances: balances
            .filter((b) => b.snapshotId === s.id)
            .map((b) => ({
              tokenId: nameOf(tokenNames, b.tokenId),
              amount: b.amount,
              usdValue: b.usdValue,
              kind: b.kind,
              selfPrice: b.selfPrice,
              platform: b.platform,
              metaJson: b.metaJson,
              note: b.note,
            }))
            .sort(
              (a, b) =>
                byText(a.tokenId, b.tokenId) || byText(a.kind, b.kind) || a.amount - b.amount,
            ),
        });
      }
    }
  }
  snapshots.sort((a, b) => byText(a.accountId, b.accountId) || a.takenAt - b.takenAt);

  const activities = (await h.manual.listAllActivity())
    .map((a) => ({
      accountId: nameOf(accountNames, a.accountId),
      tokenId: a.tokenId === null ? null : nameOf(tokenNames, a.tokenId),
      kind: a.kind,
      amount: a.amount,
      price: a.price,
      fee: a.fee,
      occurredAt: a.occurredAt,
      memo: a.memo,
      createdAt: a.createdAt,
    }))
    .sort(
      (a, b) =>
        a.occurredAt - b.occurredAt ||
        a.createdAt - b.createdAt ||
        byText(a.accountId, b.accountId),
    );

  return {
    tokens: tokens.map((t) => ({
      ...t,
      id: nameOf(tokenNames, t.id),
      refs: [...t.refs].sort(
        (a, b) => byText(a.namer, b.namer) || byText(a.localName, b.localName),
      ),
    })),
    accounts: accounts.map((a) => ({
      id: nameOf(accountNames, a.id),
      connectorId: a.connectorId,
      platform: a.platform,
      label: a.label,
      archivedAt: a.archivedAt,
      creds: creds.get(a.id) ?? null,
    })),
    snapshots,
    activities,
  };
}

const parsed = <T>(json: string | null): T | undefined =>
  json === null ? undefined : (JSON.parse(json) as T);

/** The same find-or-create sequence the import endpoint runs: tokens, accounts, snapshots, activities, ids remapped on the way. */
export async function importDump(
  h: TransferHandles,
  dump: TransferDump,
): Promise<{ accounts: number; snapshots: number; activities: number }> {
  const created = { accounts: 0, snapshots: 0, activities: 0 };
  const tokenIds = new Map<string, string>();
  for (const { id, refs, ...token } of dump.tokens) {
    tokenIds.set(id, await h.transfer.importToken(token, refs));
  }
  const accountIds = new Map<string, string>();
  for (const a of dump.accounts) {
    const out = await h.transfer.importAccount({
      connectorId: a.connectorId as Parameters<
        TransferHandles["accounts"]["create"]
      >[0]["connectorId"],
      platform: a.platform ?? undefined,
      label: a.label,
      creds: a.creds,
      archivedAt: a.archivedAt,
    });
    accountIds.set(a.id, out.id);
    if (out.created) created.accounts += 1;
  }
  const idOf = (ids: Map<string, string>, name: string): string => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`dump references an unknown id: ${name}`);
    return id;
  };
  for (const s of dump.snapshots) {
    const out = await h.transfer.importSnapshot(idOf(accountIds, s.accountId), {
      takenAt: s.takenAt,
      totalUsd: s.totalUsd,
      note: parsed<Note[]>(s.note),
      balances: s.balances.map((b) => ({
        tokenId: idOf(tokenIds, b.tokenId),
        amount: b.amount,
        usdValue: b.usdValue,
        kind: b.kind as Parameters<
          TransferHandles["snapshots"]["write"]
        >[1]["balances"][number]["kind"],
        selfPrice: b.selfPrice ?? undefined,
        platform: b.platform ?? undefined,
        meta: parsed<Record<string, unknown>>(b.metaJson),
        note: parsed<Note>(b.note),
      })),
    });
    if (out.created) created.snapshots += 1;
  }
  for (const a of dump.activities) {
    if (a.tokenId === null) continue;
    const out = await h.transfer.importManualActivity(
      idOf(accountIds, a.accountId),
      idOf(tokenIds, a.tokenId),
      {
        kind: a.kind,
        amount: a.amount,
        price: a.price,
        fee: a.fee,
        occurredAt: a.occurredAt,
        memo: a.memo,
        createdAt: a.createdAt,
      },
    );
    if (out.created) created.activities += 1;
  }
  return created;
}
