import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { DbClient } from "../client";
import type { NotFound } from "../errors";
import {
  accounts,
  manualActivity,
  portfolioAccounts,
  portfolios,
  snapshots,
  tags,
  tokenRefs,
  tokens,
  userSettings,
} from "../schema";
import type { CreateAccountInput } from "./accounts";
import { type ManualActivityInput, makeManualStore } from "./manual";
import { assertAccountOwned, assertPortfolioOwned, assertTokenOwned } from "./ownership";
import { ensureDefault } from "./portfolios";
import type { UserSettingsView } from "./settings";
import { makeSnapshotStore, type WriteSnapshotInput } from "./snapshots";

// Export / import of a user's data; tokens travel with their refs.

// Price fields and TTLs aren't exported: market data can be refetched.
export interface ExportToken {
  id: string;
  symbol: string;
  name: string;
  logo: string | null;
  providerLogo: string | null;
  marketCapRank: number | null;
  refs: { namer: string; localName: string }[];
}

export interface ImportTokenInput {
  symbol: string;
  name: string;
  logo?: string | null;
  providerLogo?: string | null;
  marketCapRank?: number | null;
}

interface ImportPortfolioInput {
  name: string;
  isDefault: boolean;
  sortOrder: number;
  createdAt: number;
}

interface ImportTagInput {
  portfolioId: string;
  name: string;
  sortOrder: number;
  createdAt: number;
}

// Merge-style import: find-or-create by natural content keys, so re-importing or merging files is
// idempotent. Always mints new ids (ids are global PKs; dedup uses per-user natural keys).
export const makeTransferStore = (client: DbClient["Service"], userId: string) => {
  const snapshotStore = makeSnapshotStore(client, userId);
  const manualStore = makeManualStore(client, userId);

  return {
    listTokensForExport: (): Effect.Effect<ExportToken[]> =>
      Effect.gen(function* () {
        const rows = yield* client.query((db) =>
          db
            .select({
              id: tokens.id,
              symbol: tokens.symbol,
              name: tokens.name,
              logo: tokens.logo,
              providerLogo: tokens.providerLogo,
              marketCapRank: tokens.marketCapRank,
            })
            .from(tokens)
            .where(eq(tokens.userId, userId))
            .orderBy(asc(tokens.id)),
        );
        if (rows.length === 0) return [];
        const refRows = yield* client.query((db) =>
          db
            .select({
              tokenId: tokenRefs.tokenId,
              namer: tokenRefs.namer,
              localName: tokenRefs.localName,
            })
            .from(tokenRefs)
            .where(eq(tokenRefs.userId, userId)),
        );
        const byToken = new Map<string, { namer: string; localName: string }[]>();
        for (const r of refRows) {
          const ref = { namer: r.namer, localName: r.localName };
          const arr = byToken.get(r.tokenId);
          if (arr) arr.push(ref);
          else byToken.set(r.tokenId, [ref]);
        }
        return rows.map((t) => ({ ...t, refs: byToken.get(t.id) ?? [] }));
      }),

    /**
     * Find-or-create: if any ref already maps to a local token, reuse it and attach the missing refs;
     * otherwise insert a new token with all refs. Returns the final token id for old->new mapping.
     * Known limit: refs hitting different local tokens get merged into the first hit. Import only
     * targets an empty database, so that path doesn't reach it.
     */
    // Untargeted ON CONFLICT: a clash on either the PK or the (user, token, namer) index is skipped,
    // also between two refs of the same statement.
    importToken: (
      t: ImportTokenInput,
      refs: readonly { namer: string; localName: string }[],
      now: () => number = Date.now,
    ): Effect.Effect<string> =>
      Effect.gen(function* () {
        if (refs.length > 0) {
          const hit = yield* client.query((db) =>
            db
              .select({ tokenId: tokenRefs.tokenId })
              .from(tokenRefs)
              .where(
                and(
                  eq(tokenRefs.userId, userId),
                  or(
                    ...refs.map((r) =>
                      and(eq(tokenRefs.namer, r.namer), eq(tokenRefs.localName, r.localName)),
                    ),
                  ),
                ),
              )
              .limit(1),
          );
          const target = hit[0]?.tokenId;
          if (target) {
            // Reusing: attach the refs it lacks; clashes are skipped.
            yield* client.query((db) =>
              db
                .insert(tokenRefs)
                .values(
                  refs.map((r) => ({
                    userId,
                    namer: r.namer,
                    localName: r.localName,
                    tokenId: target,
                  })),
                )
                .onConflictDoNothing(),
            );
            return target;
          }
        }

        const id = crypto.randomUUID();
        yield* client.transaction(async (tx) => {
          await tx.insert(tokens).values({
            id,
            userId,
            symbol: t.symbol,
            name: t.name,
            logo: t.logo ?? null,
            providerLogo: t.providerLogo ?? null,
            marketCapRank: t.marketCapRank ?? null,
            infoExpiresAt: now(), // stale on insert, so the next refresh fills name/logo/price
          });
          if (refs.length === 0) return;
          await tx
            .insert(tokenRefs)
            .values(
              refs.map((r) => ({ userId, namer: r.namer, localName: r.localName, tokenId: id })),
            )
            .onConflictDoNothing();
        });
        return id;
      }),

    /**
     * Natural key: the name, compared like `portfolios_user_name_uidx`. An unmatched default maps onto
     * the user's own default, which keeps its name; only a user without one gets the file's.
     */
    importPortfolio: (
      input: ImportPortfolioInput,
    ): Effect.Effect<{ id: string; created: boolean }> =>
      client.transaction(async (tx) => {
        const name = input.name.trim();
        const [named] = await tx
          .select({ id: portfolios.id })
          .from(portfolios)
          .where(
            and(
              eq(portfolios.userId, userId),
              sql`lower(btrim(${portfolios.name}) collate "C") = lower(btrim(${name}) collate "C")`,
            ),
          )
          .limit(1);
        if (named) return { id: named.id, created: false };
        if (input.isDefault) {
          const [current] = await tx
            .select({ id: portfolios.id })
            .from(portfolios)
            .where(and(eq(portfolios.userId, userId), eq(portfolios.isDefault, true)))
            .limit(1);
          if (current) return { id: current.id, created: false };
        }
        const id = crypto.randomUUID();
        await tx.insert(portfolios).values({ id, userId, ...input, name });
        return { id, created: true };
      }),

    /** Natural key: (portfolio, name), compared like `tags_user_portfolio_name_uidx`. */
    importTag: (input: ImportTagInput): Effect.Effect<{ id: string; created: boolean }, NotFound> =>
      Effect.gen(function* () {
        yield* assertPortfolioOwned(client, userId, input.portfolioId);
        return yield* client.transaction(async (tx) => {
          const name = input.name.trim();
          const [named] = await tx
            .select({ id: tags.id })
            .from(tags)
            .where(
              and(
                eq(tags.userId, userId),
                eq(tags.portfolioId, input.portfolioId),
                sql`lower(${tags.name} collate "C") = lower(${name} collate "C")`,
              ),
            )
            .limit(1);
          if (named) return { id: named.id, created: false };
          const id = crypto.randomUUID();
          await tx.insert(tags).values({ id, userId, ...input, name });
          return { id, created: true };
        });
      }),

    /** The stored row only: a user who never changed a setting has nothing to carry over. */
    storedSettings: (): Effect.Effect<UserSettingsView | undefined> =>
      client.query((db) =>
        db
          .select({
            valuationMode: userSettings.valuationMode,
            hideBalances: userSettings.hideBalances,
          })
          .from(userSettings)
          .where(eq(userSettings.userId, userId))
          .then((rows) => rows[0]),
      ),

    /** Never overrides settings chosen here: written only when the user has none stored. */
    importSettings: (input: UserSettingsView): Effect.Effect<{ created: boolean }> =>
      Effect.map(
        client.query((db) =>
          db
            .insert(userSettings)
            .values({ userId, ...input, updatedAt: Date.now() })
            .onConflictDoNothing()
            .returning({ userId: userSettings.userId }),
        ),
        (rows) => ({ created: rows.length > 0 }),
      ),

    /** Natural key: (connectorId, platform, label, creds). Archive state is mutable, not part of it. */
    importAccount: (
      input: CreateAccountInput & { archivedAt?: number | null; createdAt?: number },
    ): Effect.Effect<{ id: string; created: boolean }> =>
      Effect.gen(function* () {
        const platform = input.platform ?? null;
        const creds = input.creds ?? null;
        const existing = yield* client.query((db) =>
          db
            .select({ id: accounts.id, archivedAt: accounts.archivedAt })
            .from(accounts)
            .where(
              and(
                eq(accounts.userId, userId),
                eq(accounts.connectorId, input.connectorId),
                platform === null ? isNull(accounts.platform) : eq(accounts.platform, platform),
                eq(accounts.label, input.label),
                creds === null ? isNull(accounts.creds) : eq(accounts.creds, creds),
              ),
            )
            .limit(1),
        );
        const hit = existing[0];
        if (hit) {
          if (input.archivedAt != null && hit.archivedAt == null) {
            yield* client.query((db) =>
              db
                .update(accounts)
                .set({ archivedAt: input.archivedAt })
                .where(and(eq(accounts.id, hit.id), eq(accounts.userId, userId))),
            );
          }
          return { id: hit.id, created: false };
        }
        // Account + default-portfolio membership in one transaction (one membership per account).
        const pf = yield* ensureDefault(client, userId);
        const id = crypto.randomUUID();
        yield* client.transaction(async (tx) => {
          await tx.insert(accounts).values({
            id,
            userId,
            connectorId: input.connectorId,
            platform,
            label: input.label,
            creds,
            createdAt: input.createdAt ?? Date.now(),
            archivedAt: input.archivedAt ?? null,
          });
          await tx.insert(portfolioAccounts).values({ portfolioId: pf.id, accountId: id });
        });
        return { id, created: true };
      }),

    /** Natural key: (accountId, takenAt); an existing snapshot is skipped whole. */
    importSnapshot: (
      accountId: string,
      input: WriteSnapshotInput,
    ): Effect.Effect<{ created: boolean }, NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        const existing = yield* client.query((db) =>
          db
            .select({ id: snapshots.id })
            .from(snapshots)
            .where(and(eq(snapshots.accountId, accountId), eq(snapshots.takenAt, input.takenAt)))
            .limit(1),
        );
        if (existing[0]) return { created: false };
        yield* snapshotStore.write(accountId, input);
        return { created: true };
      }),

    // Natural key is the whole row including createdAt: same-occurredAt rows that differ only in
    // createdAt are distinct events, and dropping it would merge them and lose amounts.
    importManualActivity: (
      accountId: string,
      tokenId: string,
      input: ManualActivityInput,
    ): Effect.Effect<{ created: boolean }, NotFound> =>
      Effect.gen(function* () {
        yield* assertAccountOwned(client, userId, accountId);
        yield* assertTokenOwned(client, userId, tokenId);
        const price = input.price ?? null;
        const fee = input.fee ?? null;
        const memo = input.memo ?? null;
        const existing = yield* client.query((db) =>
          db
            .select({ id: manualActivity.id })
            .from(manualActivity)
            .where(
              and(
                eq(manualActivity.accountId, accountId),
                eq(manualActivity.tokenId, tokenId),
                eq(manualActivity.kind, input.kind),
                eq(manualActivity.amount, input.amount),
                price === null ? isNull(manualActivity.price) : eq(manualActivity.price, price),
                fee === null ? isNull(manualActivity.fee) : eq(manualActivity.fee, fee),
                eq(manualActivity.occurredAt, input.occurredAt),
                memo === null ? isNull(manualActivity.memo) : eq(manualActivity.memo, memo),
                input.createdAt != null ? eq(manualActivity.createdAt, input.createdAt) : undefined,
              ),
            )
            .limit(1),
        );
        if (existing[0]) return { created: false };
        yield* manualStore.recordActivity(accountId, tokenId, input);
        return { created: true };
      }),
  };
};
