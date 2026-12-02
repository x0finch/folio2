import type { ConnectorId } from "@folio/connectors-basic";
import { and, eq, isNotNull } from "drizzle-orm";
import { Effect } from "effect";
import type { DbClient } from "../client";
import type { Drizzle } from "../connect";
import { NotFound } from "../errors";
import { accounts, jobs, portfolioAccounts } from "../schema";
import type { AccountSafe } from "../schema/types";
import { assertPortfolioOwned } from "./ownership";
import { ensureDefault } from "./portfolios";
import type { SyncFailure } from "./sync-rounds";

/** What went wrong in an account's last sync; cleared by a clean sync or new credentials. */
export interface AccountSyncIssue {
  /** When the sync that hit it ended. */
  at: number;
  failure: SyncFailure;
  /**
   * Only when that sync still wrote a snapshot: the wallets it couldn't read, which show their last
   * known balances, read at `since` (absent: there were none).
   */
  wallets?: { name: string; wallet?: string; since?: number }[];
  /** When a follow-up attempt is queued for: set only when the upstream said how long to wait. */
  retryAt?: number;
}

const parseIssue = (raw: string | null): AccountSyncIssue | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AccountSyncIssue;
    return typeof parsed?.at === "number" && typeof parsed.failure?.tier === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
};

// A wallet unread in the previous sync too still shows the rows read back then.
const keepEarliestSince = (
  next: AccountSyncIssue,
  previous: AccountSyncIssue | null,
): AccountSyncIssue => {
  if (!next.wallets || !previous?.wallets) return next;
  const since = new Map(previous.wallets.map((w) => [w.name, w.since]));
  return {
    ...next,
    wallets: next.wallets.map((w) => {
      const earlier = since.get(w.name);
      return earlier === undefined ? w : { ...w, since: earlier };
    }),
  };
};

// Excludes creds (holds secret ciphertext); regular reads use only these columns.
const accountSafeColumns = {
  id: accounts.id,
  userId: accounts.userId,
  connectorId: accounts.connectorId,
  platform: accounts.platform,
  label: accounts.label,
  createdAt: accounts.createdAt,
  archivedAt: accounts.archivedAt,
};

export interface CreateAccountInput {
  connectorId: ConnectorId;
  platform?: string;
  label: string;
  creds: string | null; // creds map as JSON, opaque to db
  /** Absent: the user's default portfolio. */
  portfolioId?: string;
}

export type AccountWithPortfolio = AccountSafe & { portfolioId: string | null };

export interface AccountRawCreds {
  id: string;
  creds: string | null;
}

// System-level query, the one controlled exception to per-user scoping: lets the scheduled sync
// enumerate users. Returns only user ids; never call it from request handlers.
export const makeGlobalAccountStore = (client: DbClient["Service"]) => {
  return {
    listUserIds: (): Effect.Effect<string[]> =>
      Effect.map(
        client.query((db) => db.selectDistinct({ userId: accounts.userId }).from(accounts)),
        (rows) => rows.map((r) => r.userId),
      ),
  };
};

export const portfolioForNewAccount = (
  client: DbClient["Service"],
  userId: string,
  portfolioId: string | undefined,
): Effect.Effect<string, NotFound> =>
  portfolioId === undefined
    ? Effect.map(ensureDefault(client, userId), (pf) => pf.id)
    : Effect.as(assertPortfolioOwned(client, userId, portfolioId), portfolioId);

// Invariant: every account has exactly one membership row, so both rows go into the caller's
// transaction and the account never drops out of the portfolio view.
export const insertAccount = async (
  tx: Drizzle,
  userId: string,
  portfolioId: string,
  input: CreateAccountInput,
): Promise<AccountSafe> => {
  const row = {
    id: crypto.randomUUID(),
    userId,
    connectorId: input.connectorId,
    platform: input.platform ?? null,
    label: input.label,
    createdAt: Date.now(),
  };
  await tx.insert(accounts).values({ ...row, creds: input.creds });
  await tx.insert(portfolioAccounts).values({ portfolioId, accountId: row.id });
  return { ...row, archivedAt: null };
};

// A write that matched no row of this user's: the id is missing or someone else's.
const touchedOne = (
  id: string,
  write: Effect.Effect<readonly unknown[]>,
): Effect.Effect<void, NotFound> =>
  Effect.flatMap(write, (rows) =>
    rows.length === 0 ? Effect.fail(new NotFound({ entity: "account", id })) : Effect.void,
  );

export const makeAccountStore = (client: DbClient["Service"], userId: string) => {
  return {
    create: (input: CreateAccountInput): Effect.Effect<AccountSafe, NotFound> =>
      Effect.gen(function* () {
        const portfolioId = yield* portfolioForNewAccount(client, userId, input.portfolioId);
        return yield* client.transaction((tx) => insertAccount(tx, userId, portfolioId, input));
      }),

    list: (): Effect.Effect<AccountSafe[]> =>
      client.query((db) =>
        db.select(accountSafeColumns).from(accounts).where(eq(accounts.userId, userId)),
      ),

    // portfolioId is null without a membership row (readers fall back to the default portfolio).
    // One joined query rather than two round trips.
    listWithPortfolio: (): Effect.Effect<AccountWithPortfolio[]> =>
      client.query((db) =>
        db
          .select({ ...accountSafeColumns, portfolioId: portfolioAccounts.portfolioId })
          .from(accounts)
          .leftJoin(portfolioAccounts, eq(portfolioAccounts.accountId, accounts.id))
          .where(eq(accounts.userId, userId)),
      ),

    getById: (id: string): Effect.Effect<AccountSafe | null> =>
      Effect.map(
        client.query((db) =>
          db
            .select(accountSafeColumns)
            .from(accounts)
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId))),
        ),
        (rows) => rows[0] ?? null,
      ),

    /** New credentials void the last sync's issue: it was about the old ones. */
    setCredentials: (id: string, creds: string): Effect.Effect<void> =>
      Effect.asVoid(
        client.query((db) =>
          db
            .update(accounts)
            .set({ creds, syncIssue: null })
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId))),
        ),
      ),

    /** Raw creds JSON including secret ciphertext: server-side only, never sent to the client. */
    getRawCreds: (id: string): Effect.Effect<string | null> =>
      Effect.map(
        client.query((db) =>
          db
            .select({ creds: accounts.creds })
            .from(accounts)
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId))),
        ),
        (rows) => rows[0]?.creds ?? null,
      ),

    /** Accounts whose last sync had an issue; an unreadable value counts as none. */
    listSyncIssues: (): Effect.Effect<{ id: string; issue: AccountSyncIssue }[]> =>
      Effect.map(
        client.query((db) =>
          db
            .select({ id: accounts.id, syncIssue: accounts.syncIssue })
            .from(accounts)
            .where(and(eq(accounts.userId, userId), isNotNull(accounts.syncIssue))),
        ),
        (rows) =>
          rows.flatMap((r) => {
            const issue = parseIssue(r.syncIssue);
            return issue ? [{ id: r.id, issue }] : [];
          }),
      ),

    /**
     * Records the outcome of a sync: `null` for a clean one. Writes only on a change, so a clean
     * sync after a clean sync doesn't bump the data version. `jobs` (the follow-up the issue
     * promises) are inserted in the same transaction, only if the account exists.
     */
    recordSyncIssue: (
      id: string,
      issue: AccountSyncIssue | null,
      followUps: readonly { body: string; runAt: number }[] = [],
    ): Effect.Effect<void> =>
      Effect.asVoid(
        client.transaction(async (tx) => {
          const mine = and(eq(accounts.id, id), eq(accounts.userId, userId));
          const rows = await tx
            .select({ syncIssue: accounts.syncIssue })
            .from(accounts)
            .where(mine);
          if (rows.length === 0) return;
          if (followUps.length > 0) await tx.insert(jobs).values([...followUps]);
          const previous = rows[0].syncIssue;
          const next = issue && JSON.stringify(keepEarliestSince(issue, parseIssue(previous)));
          if ((next ?? null) === previous) return;
          await tx
            .update(accounts)
            .set({ syncIssue: next ?? null })
            .where(mine);
        }),
      ),

    /** The last sync's issue on one account; none when it's clean, unreadable or not yours. */
    getSyncIssue: (id: string): Effect.Effect<AccountSyncIssue | null> =>
      Effect.map(
        client.query((db) =>
          db
            .select({ syncIssue: accounts.syncIssue })
            .from(accounts)
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId))),
        ),
        (rows) => parseIssue(rows[0]?.syncIssue ?? null),
      ),

    listRawCreds: (): Effect.Effect<AccountRawCreds[]> =>
      client.query((db) =>
        db
          .select({ id: accounts.id, creds: accounts.creds })
          .from(accounts)
          .where(eq(accounts.userId, userId)),
      ),

    rename: (id: string, label: string): Effect.Effect<void, NotFound> =>
      touchedOne(
        id,
        client.query((db) =>
          db
            .update(accounts)
            .set({ label })
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
            .returning({ id: accounts.id }),
        ),
      ),

    setArchived: (id: string, archived: boolean): Effect.Effect<void, NotFound> =>
      touchedOne(
        id,
        client.query((db) =>
          db
            .update(accounts)
            .set({ archivedAt: archived ? Date.now() : null })
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
            .returning({ id: accounts.id }),
        ),
      ),

    /** Snapshots, memberships and manual activity go with it via ON DELETE CASCADE. */
    remove: (id: string): Effect.Effect<void, NotFound> =>
      touchedOne(
        id,
        client.query((db) =>
          db
            .delete(accounts)
            .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
            .returning({ id: accounts.id }),
        ),
      ),
  };
};
