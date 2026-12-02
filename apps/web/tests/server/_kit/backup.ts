import { exportStream } from "@/lib/server/io/export-stream";
import { importData } from "@/lib/server/io/import-data";
import { runForUser } from "@/lib/server/runtime";
import { dbFor } from "./db-effect";

// The backup's real wire path for tests: GET /api/export's stream and POST /api/import's reader, run as a user.

export const exportText = async (userId: string): Promise<string> =>
  new Response(await runForUser(userId, exportStream())).text();

export const exportRecords = async (userId: string): Promise<Record<string, unknown>[]> =>
  (await exportText(userId))
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

export const importText = (userId: string, file: string | Uint8Array<ArrayBuffer>) =>
  runForUser(userId, importData(new Response(file).body!.getReader()));

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Everything a backup carries, as stored, with every id replaced by what it names (a token's symbol, an
 * account's label, a portfolio's or tag's name), so two users' data compare value for value.
 */
export async function storedBackup(userId: string) {
  const db = dbFor(userId);
  const tokens = await db.transfer.listTokensForExport();
  const accounts = await db.accounts.list();
  const portfolios = await db.portfolios.list();
  const tags = await db.tags.list();
  const symbol = new Map(tokens.map((t) => [t.id, t.symbol]));
  const label = new Map(accounts.map((a) => [a.id, a.label]));
  const portfolio = new Map(portfolios.map((p) => [p.id, p.name]));
  const tag = new Map(tags.map((t) => [t.id, t.name]));
  const creds = new Map((await db.accounts.listRawCreds()).map((c) => [c.id, c.creds]));
  const memberships = new Map(
    (await db.portfolios.listMemberships()).map((m) => [m.accountId, m.portfolioId]),
  );
  const links = await db.tags.listAccountLinks();

  const snapshots = [];
  for (const a of accounts) {
    const page = await db.snapshots.listPage(a.id, 10_000);
    const balances = await db.snapshots.balancesFor(page.map((s) => s.id));
    for (const s of page) {
      snapshots.push({
        account: a.label,
        takenAt: s.takenAt,
        totalUsd: s.totalUsd,
        note: s.note,
        balances: balances
          .filter((b) => b.snapshotId === s.id)
          .map(({ id: _id, snapshotId: _s, tokenId, ...b }) => ({
            token: symbol.get(tokenId),
            ...b,
          }))
          .sort((x, y) => byText(String(x.token), String(y.token)) || byText(x.kind, y.kind)),
      });
    }
  }

  return {
    tokens: tokens
      .map(({ id: _id, refs, ...t }) => ({
        ...t,
        refs: refs.map((r) => `${r.namer}/${r.localName}`).sort(),
      }))
      .sort((x, y) => byText(x.symbol, y.symbol)),
    portfolios: portfolios
      .map(({ id: _id, userId: _u, ...p }) => p)
      .sort((x, y) => byText(x.name, y.name)),
    accounts: accounts
      .map((a) => ({
        label: a.label,
        connectorId: a.connectorId,
        platform: a.platform,
        archivedAt: a.archivedAt,
        creds: creds.get(a.id) ?? null,
        portfolio: portfolio.get(memberships.get(a.id) ?? ""),
        tags: links
          .filter((l) => l.accountId === a.id)
          .map((l) => tag.get(l.tagId))
          .sort(),
      }))
      .sort((x, y) => byText(x.label, y.label)),
    tags: tags
      .map((t) => ({
        portfolio: portfolio.get(t.portfolioId),
        name: t.name,
        sortOrder: t.sortOrder,
        createdAt: t.createdAt,
      }))
      .sort((x, y) => byText(`${x.portfolio}/${x.name}`, `${y.portfolio}/${y.name}`)),
    snapshots: snapshots.sort((x, y) => byText(x.account, y.account) || x.takenAt - y.takenAt),
    activities: (await db.manual.listAllActivity()).map(
      ({ id: _id, accountId, tokenId, ...a }) => ({
        account: label.get(accountId),
        token: symbol.get(tokenId ?? ""),
        ...a,
      }),
    ),
    tabPins: (await db.tabPins.list()).map((p) => ({
      kind: p.kind,
      target: p.tagId ? tag.get(p.tagId) : p.accountId ? label.get(p.accountId) : p.connectorId,
      sortOrder: p.sortOrder,
    })),
    settings: await db.transfer.storedSettings(),
  };
}
