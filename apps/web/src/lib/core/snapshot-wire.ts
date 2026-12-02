import { Note } from "@folio/connectors-basic";
import type { BalanceRawRow, SnapshotRawRow } from "@folio/db";
import type { AccountSnapshotEntry, BalanceView } from "./portfolio";

// Raw database rows (positional tuples, unparsed JSON): parsing and validation happen in the browser,
// so the server does no per-row work on the hottest read.
export interface SnapshotsWire {
  snapshots: SnapshotRawRow[];
  balances: BalanceRawRow[];
}

// A corrupt note yields undefined rather than breaking the whole page.
function parseBalanceNote(raw: string | null | undefined): Note | undefined {
  if (!raw) return undefined;
  try {
    const r = Note.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

function parseAccountNote(raw: string | null): Note[] | undefined {
  if (!raw) return undefined;
  try {
    const r = Note.array().safeParse(JSON.parse(raw));
    return r.success && r.data.length > 0 ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** Preserves the server's snapshot row order. */
export function snapshotsFromWire(wire: SnapshotsWire): AccountSnapshotEntry[] {
  const byAccount = new Map<string, BalanceView[]>();
  for (const [
    accountId,
    id,
    amount,
    usdValue,
    kind,
    selfPrice,
    platform,
    tokenId,
    metaJson,
    note,
  ] of wire.balances) {
    const parsedNote = parseBalanceNote(note);
    const view: BalanceView = {
      id,
      amount,
      usdValue,
      kind,
      selfPrice,
      platform,
      tokenId,
      metaJson,
      ...(parsedNote ? { note: parsedNote } : {}),
    };
    const arr = byAccount.get(accountId);
    if (arr) arr.push(view);
    else byAccount.set(accountId, [view]);
  }
  return wire.snapshots.map(([accountId, takenAt, totalUsd, note]) => ({
    accountId,
    takenAt,
    totalUsd,
    note: parseAccountNote(note),
    balances: byAccount.get(accountId) ?? [],
  }));
}
