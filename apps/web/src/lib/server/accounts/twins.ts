import { type AccountWithPortfolio, Database, type DbRequest } from "@folio/db";
import { Effect } from "effect";
import { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { readStoredCreds } from "@/lib/server/creds";

/** An account as the one-wallet-per-portfolio rule sees it: where it is, and what it reads from. */
export interface Peer extends AccountWithPortfolio {
  /** Its membership, or the default for an account without one. */
  readonly portfolioId: string;
  /** Undefined for a connector with no upstream (manual), which is never a twin. */
  readonly identity: string | undefined;
}

/** The user's accounts with their portfolio and identity, and the id of their default portfolio. */
export const loadPeers = (): Effect.Effect<
  { readonly defaultId: string; readonly peers: readonly Peer[] },
  never,
  ConnectorRegistry | Database | DbRequest
> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const connectors = yield* ConnectorRegistry;
    const defaultId = (yield* db.portfolios.ensureDefault()).id;
    const [rows, raw] = yield* Effect.all([
      db.accounts.listWithPortfolio(),
      db.accounts.listRawCreds(),
    ]);
    const credsOf = new Map(raw.map((r) => [r.id, r.creds]));
    const peers = rows.map((r) => ({
      ...r,
      portfolioId: r.portfolioId ?? defaultId,
      identity: connectors.identity(r.connectorId, readStoredCreds(credsOf.get(r.id)) ?? {}),
    }));
    return { defaultId, peers };
  });

/**
 * The active account in `portfolioId` that reads from the same wallet or key as `identity`, if any.
 * Archived accounts count toward nothing, and an account is never its own twin.
 */
export const twinIn = (
  peers: readonly Peer[],
  portfolioId: string,
  wanted: {
    readonly connectorId: string;
    readonly identity: string | undefined;
    readonly id?: string;
  },
): Peer | undefined =>
  wanted.identity === undefined
    ? undefined
    : peers.find(
        (p) =>
          p.id !== wanted.id &&
          p.archivedAt == null &&
          p.portfolioId === portfolioId &&
          p.connectorId === wanted.connectorId &&
          p.identity === wanted.identity,
      );
