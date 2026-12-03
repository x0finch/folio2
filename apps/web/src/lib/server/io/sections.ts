import type { ConnectorId } from "@folio/connectors";
import type { Note } from "@folio/connectors-basic";
import { Database, type DbRequest, type SnapshotBalance } from "@folio/db";
import { Effect, Option, Schema, Stream } from "effect";
import { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { categorizeFields, readStoredCreds, SEMI_PREFIX, safeView } from "@/lib/server/creds";
import { assertPinCap } from "@/lib/server/tab-pins/create";
import {
  AccountRecord,
  AccountTagRecord,
  accountRecord,
  ManualActivityRecord,
  manualActivityRecord,
  PortfolioMemberRecord,
  PortfolioRecord,
  SettingsRecord,
  SnapshotRecord,
  snapshotRecord,
  TabPinRecord,
  TagRecord,
  TokenRecord,
  tokenRecord,
} from "./records";

// One entry per record type, in file order: a record only references ids of sections above it, because
// the import applies the file in one pass. Ids are the exporting database's; import maps each to the row
// it created or matched here. Every import is find-or-create on a natural key, so a re-import adds
// nothing and a second file merges. Adding a section = one entry here plus its table's `TABLE_BACKUP` line in @folio/db.

type Services = Database | DbRequest | ConnectorRegistry;

export interface ImportState {
  readonly tokens: Map<string, string>;
  readonly portfolios: Map<string, string>;
  readonly accounts: Map<string, { readonly id: string; readonly created: boolean }>;
  readonly tags: Map<string, string>;
  /** How many pins the user had before this import's first one. */
  pinsBefore?: number;
  /** The user's tokens, read before this import's first one: `importToken` reuses a token without saying so. */
  knownTokens?: Set<string>;
  /** The user's account-tag links as `accountId tagId`, read before this import's first one: `attach` is silent too. */
  knownLinks?: Set<string>;
  /** The user's accounts as the import matches them, read before its first account; grows with each one it creates. */
  accountsHere?: AccountHere[];
}

interface AccountHere {
  readonly id: string;
  readonly connectorId: string;
  readonly label: string;
  readonly createdAt: number;
  /** What it reads from, as a file can show it (`safeView`); undefined for a connector with no upstream (manual). */
  readonly identity: string | undefined;
  /** Already stands for an account of this file. */
  claimed: boolean;
}

/**
 * Which account here a file's account is, surviving a rename: the same id (the file is this user's own), else
 * the same wallet or key, else for a manual account the same creation time. A file from before creation times
 * were exported falls back to the label (in `importAccount`). One account here stands for one in the file
 * while another is left; a key the file holds twice still never becomes two accounts here.
 */
const findAccountHere = (
  here: readonly AccountHere[],
  record: { id: string; connectorId: string; label: string; createdAt?: number },
  identity: string | undefined,
): AccountHere | undefined => {
  const sameKind = here.filter((a) => a.connectorId === record.connectorId);
  const byId = sameKind.find((a) => a.id === record.id);
  if (byId) return byId;
  const candidates = sameKind.filter((a) =>
    identity !== undefined
      ? a.identity === identity
      : record.createdAt !== undefined && a.createdAt === record.createdAt,
  );
  const free = candidates.filter((a) => !a.claimed);
  return free.find((a) => a.label === record.label) ?? free[0] ?? candidates[0];
};

/** What one record did here: added a row, matched one already here, or was skipped. */
export type Landing = "created" | "matched" | "skipped";

const landing = (created: boolean): Landing => (created ? "created" : "matched");

interface Section<Count extends string> {
  readonly type: string;
  /** Key in the import's counts. */
  readonly count: Count;
  readonly schema: Schema.Top;
  readonly export: Stream.Stream<unknown, never, Services>;
  /** Decodes one record without writing anything. */
  readonly check: (record: unknown) => Effect.Effect<void, Schema.SchemaError>;
  /** Decodes and applies one record; skipped = its references didn't land, or it would break a rule here. */
  readonly import: (
    record: unknown,
    state: ImportState,
  ) => Effect.Effect<Landing, Schema.SchemaError, Services>;
}

const ALL_ISSUES = { errors: "all" } as const;

const section = <
  const Count extends string,
  S extends Schema.Codec<{ readonly type: string }>,
>(def: {
  readonly type: S["Type"]["type"];
  readonly count: Count;
  readonly schema: S;
  readonly export: Stream.Stream<S["Type"], never, Services>;
  readonly import: (
    record: S["Type"],
    state: ImportState,
  ) => Effect.Effect<Landing, never, Services>;
}): Section<Count> => {
  const decode = Schema.decodeUnknownEffect(def.schema, ALL_ISSUES);
  return {
    ...def,
    check: (record) => Effect.asVoid(decode(record)),
    import: (record, state) =>
      Effect.flatMap(decode(record), (decoded) => def.import(decoded, state)),
  };
};

const fromDb = <A>(
  read: (db: Database["Service"]) => Effect.Effect<Iterable<A>, never, DbRequest>,
): Stream.Stream<A, never, Database | DbRequest> =>
  Stream.fromIterableEffect(Effect.flatMap(Database, read));

// Bounded by the balance rows one page buffers, not by bind parameters.
export const SNAPSHOT_PAGE = 200;

const snapshotPages = (
  db: Database["Service"],
  accountId: string,
): Stream.Stream<typeof SnapshotRecord.Type, never, DbRequest> =>
  Stream.paginate(undefined as { takenAt: number; id: string } | undefined, (after) =>
    Effect.gen(function* () {
      const page = yield* db.snapshots.listPage(accountId, SNAPSHOT_PAGE, after);
      const bySnapshot = new Map<string, SnapshotBalance[]>();
      for (const b of yield* db.snapshots.balancesFor(page.map((s) => s.id))) {
        const group = bySnapshot.get(b.snapshotId);
        if (group) group.push(b);
        else bySnapshot.set(b.snapshotId, [b]);
      }
      const last = page.at(-1);
      const next = page.length < SNAPSHOT_PAGE || !last ? Option.none() : Option.some(last);
      return [page.map((s) => snapshotRecord(s, bySnapshot.get(s.id) ?? [])), next] as const;
    }),
  );

export const SECTIONS = [
  section({
    type: "token",
    count: "tokens",
    schema: TokenRecord,
    export: fromDb((db) => db.transfer.listTokensForExport()).pipe(Stream.map(tokenRecord)),
    import: (r, state) =>
      Effect.gen(function* () {
        const db = yield* Database;
        state.knownTokens ??= new Set((yield* db.transfer.listTokensForExport()).map((t) => t.id));
        const id = yield* db.transfer.importToken(
          {
            symbol: r.symbol,
            name: r.name ?? r.symbol,
            logo: r.logo ?? null,
            providerLogo: r.providerLogo ?? null,
            marketCapRank: r.marketCapRank ?? null,
          },
          r.refs,
        );
        state.tokens.set(r.id, id);
        const created = !state.knownTokens.has(id);
        state.knownTokens.add(id);
        return landing(created);
      }),
  }),

  // Before accounts, so a fresh user's default portfolio is the file's rather than one minted for the first account.
  section({
    type: "portfolio",
    count: "portfolios",
    schema: PortfolioRecord,
    export: fromDb((db) => db.portfolios.list()).pipe(
      Stream.map((p) => ({
        type: "portfolio" as const,
        id: p.id,
        name: p.name,
        isDefault: p.isDefault,
        sortOrder: p.sortOrder,
        createdAt: p.createdAt,
      })),
    ),
    import: ({ id, type: _, ...input }, state) =>
      Effect.gen(function* () {
        const landed = yield* (yield* Database).transfer.importPortfolio(input);
        state.portfolios.set(id, landed.id);
        return landing(landed.created);
      }),
  }),

  section({
    type: "account",
    count: "accounts",
    schema: AccountRecord,
    export: Stream.unwrap(
      Effect.gen(function* () {
        const db = yield* Database;
        const specs = (yield* ConnectorRegistry).specs;
        const [accounts, raw] = yield* Effect.all([db.accounts.list(), db.accounts.listRawCreds()]);
        const credsOf = new Map(raw.map((c) => [c.id, c.creds]));
        // Undecryptable or unreadable creds export as none, so one bad row can't block the only way out.
        return Stream.fromIterable(accounts).pipe(
          Stream.map((a) =>
            accountRecord(
              a,
              safeView(specs[a.connectorId] ?? [], readStoredCreds(credsOf.get(a.id)) ?? {}),
            ),
          ),
        );
      }),
    ),
    import: (r, state) =>
      Effect.gen(function* () {
        const connectors = yield* ConnectorRegistry;
        const db = yield* Database;
        const specs = connectors.specs[r.connectorId as ConnectorId] ?? [];
        const fields = categorizeFields(specs);
        // Masked semi values come back as `semi_<key>` placeholders awaiting re-entry; secrets were never in the file.
        const stored: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.creds ?? {})) {
          if (fields.public.includes(k)) stored[k] = v;
          else if (fields.semi.includes(k)) stored[SEMI_PREFIX + k] = v;
        }
        // Compared as the file shows them, so a real key here matches its masked self in the file.
        const identityOf = (connectorId: string, creds: Record<string, string>) =>
          connectors.identity(
            connectorId,
            safeView(connectors.specs[connectorId as ConnectorId] ?? [], creds),
          );
        if (!state.accountsHere) {
          const [accounts, raw] = yield* Effect.all([
            db.accounts.list(),
            db.accounts.listRawCreds(),
          ]);
          const credsOf = new Map(raw.map((c) => [c.id, c.creds]));
          state.accountsHere = accounts.map((a) => ({
            id: a.id,
            connectorId: a.connectorId,
            label: a.label,
            createdAt: a.createdAt,
            identity: identityOf(a.connectorId, readStoredCreds(credsOf.get(a.id)) ?? {}),
            claimed: false,
          }));
        }
        const identity = identityOf(r.connectorId, stored);
        const here = findAccountHere(state.accountsHere, r, identity);
        if (here) {
          here.claimed = true;
          state.accounts.set(r.id, { id: here.id, created: false });
          return "matched";
        }
        const landed = yield* db.transfer.importAccount({
          connectorId: r.connectorId as ConnectorId,
          platform: r.platform,
          label: r.label,
          creds: JSON.stringify(stored),
          archivedAt: r.archivedAt,
          createdAt: r.createdAt,
        });
        state.accounts.set(r.id, landed);
        if (landed.created) {
          state.accountsHere.push({
            id: landed.id,
            connectorId: r.connectorId,
            label: r.label,
            createdAt: r.createdAt ?? Number.NaN,
            identity,
            claimed: true,
          });
        }
        return landing(landed.created);
      }),
  }),

  // Only accounts this import created move: an account that already existed stays where its owner put it.
  section({
    type: "portfolioMember",
    count: "memberships",
    schema: PortfolioMemberRecord,
    export: fromDb((db) => db.portfolios.listMemberships()).pipe(
      Stream.map((m) => ({ type: "portfolioMember" as const, ...m })),
    ),
    import: (r, state) =>
      Effect.gen(function* () {
        const account = state.accounts.get(r.accountId);
        const portfolioId = state.portfolios.get(r.portfolioId);
        if (!account?.created || !portfolioId) return "skipped";
        yield* (yield* Database).portfolios
          .assignAccount(account.id, portfolioId)
          .pipe(Effect.orDie);
        return "created";
      }),
  }),

  section({
    type: "tag",
    count: "tags",
    schema: TagRecord,
    export: fromDb((db) => db.tags.list()).pipe(
      Stream.map((t) => ({
        type: "tag" as const,
        id: t.id,
        portfolioId: t.portfolioId,
        name: t.name,
        sortOrder: t.sortOrder,
        createdAt: t.createdAt,
      })),
    ),
    import: ({ id, type: _, ...input }, state) =>
      Effect.gen(function* () {
        const portfolioId = state.portfolios.get(input.portfolioId);
        if (!portfolioId) return "skipped";
        const landed = yield* (yield* Database).transfer
          .importTag({ ...input, portfolioId })
          .pipe(Effect.orDie);
        state.tags.set(id, landed.id);
        return landing(landed.created);
      }),
  }),

  // A tag only goes on an account of its own portfolio; a link that would cross portfolios is skipped.
  section({
    type: "accountTag",
    count: "accountTags",
    schema: AccountTagRecord,
    export: fromDb((db) => db.tags.listAccountLinks()).pipe(
      Stream.map((l) => ({ type: "accountTag" as const, ...l })),
    ),
    import: (r, state) =>
      Effect.gen(function* () {
        const accountId = state.accounts.get(r.accountId)?.id;
        const tagId = state.tags.get(r.tagId);
        if (!accountId || !tagId) return "skipped";
        const db = yield* Database;
        state.knownLinks ??= new Set(
          (yield* db.tags.listAccountLinks()).map((l) => `${l.accountId} ${l.tagId}`),
        );
        const link = `${accountId} ${tagId}`;
        const created = !state.knownLinks.has(link);
        return yield* db.tags.attach(accountId, tagId).pipe(
          Effect.map((): Landing => {
            state.knownLinks?.add(link);
            return landing(created);
          }),
          Effect.catchTag("db/InvalidInput", () => Effect.succeed<Landing>("skipped")),
          Effect.orDie,
        );
      }),
  }),

  section({
    type: "snapshot",
    count: "snapshots",
    schema: SnapshotRecord,
    export: Stream.unwrap(
      Effect.map(Database, (db) =>
        Stream.fromIterableEffect(db.accounts.list()).pipe(
          Stream.flatMap((a) => snapshotPages(db, a.id)),
        ),
      ),
    ),
    import: (r, state) =>
      Effect.gen(function* () {
        const accountId = state.accounts.get(r.accountId)?.id;
        if (!accountId) return "skipped";
        // token_id is required in the database: a balance whose token isn't in the file is dropped.
        const balances = r.balances.flatMap(({ tokenId, note, ...b }) => {
          const mapped = tokenId ? state.tokens.get(tokenId) : undefined;
          return mapped ? [{ ...b, tokenId: mapped, note: note as Note | undefined }] : [];
        });
        const landed = yield* (yield* Database).transfer
          .importSnapshot(accountId, {
            takenAt: r.takenAt,
            totalUsd: r.totalUsd,
            note: r.note as Note[] | undefined,
            balances,
          })
          .pipe(Effect.orDie);
        return landing(landed.created);
      }),
  }),

  section({
    type: "manualActivity",
    count: "activities",
    schema: ManualActivityRecord,
    export: fromDb((db) => db.manual.listAllActivity()).pipe(Stream.map(manualActivityRecord)),
    import: ({ accountId, tokenId, type: _, ...activity }, state) =>
      Effect.gen(function* () {
        const account = state.accounts.get(accountId)?.id;
        const token = tokenId ? state.tokens.get(tokenId) : undefined;
        if (!account || !token) return "skipped";
        const landed = yield* (yield* Database).transfer
          .importManualActivity(account, token, {
            ...activity,
            price: activity.price ?? null,
            fee: activity.fee ?? null,
            memo: activity.memo ?? null,
          })
          .pipe(Effect.orDie);
        return landing(landed.created);
      }),
  }),

  // A pin whose target is already pinned matches it; one over the per-portfolio cap is skipped. New pins follow
  // the user's own, in the file's order.
  section({
    type: "tabPin",
    count: "tabPins",
    schema: TabPinRecord,
    export: fromDb((db) => db.tabPins.list()).pipe(
      Stream.map((p) => ({
        type: "tabPin" as const,
        kind: p.kind,
        tagId: p.tagId ?? undefined,
        accountId: p.accountId ?? undefined,
        connectorId: p.connectorId ?? undefined,
        sortOrder: p.sortOrder,
      })),
    ),
    import: (r, state) =>
      Effect.gen(function* () {
        const target = {
          kind: r.kind,
          tagId: r.kind === "tag" && r.tagId ? state.tags.get(r.tagId) : undefined,
          accountId:
            r.kind === "account" && r.accountId ? state.accounts.get(r.accountId)?.id : undefined,
          connectorId: r.kind === "connector" ? (r.connectorId as ConnectorId) : undefined,
        };
        if (!(target.tagId ?? target.accountId ?? target.connectorId)) return "skipped";
        const db = yield* Database;
        const pins = yield* db.tabPins.list();
        state.pinsBefore ??= pins.length;
        const pinned = pins.some(
          (p) =>
            p.kind === target.kind &&
            (p.tagId ?? undefined) === target.tagId &&
            (p.accountId ?? undefined) === target.accountId &&
            (p.connectorId ?? undefined) === target.connectorId,
        );
        if (pinned) return "matched";
        return yield* assertPinCap(target).pipe(
          Effect.andThen(
            db.tabPins.create({ ...target, sortOrder: state.pinsBefore + r.sortOrder }),
          ),
          Effect.as<Landing>("created"),
          Effect.catchTag("db/InvalidInput", () => Effect.succeed<Landing>("skipped")),
          Effect.orDie,
        );
      }),
  }),

  section({
    type: "settings",
    count: "settings",
    schema: SettingsRecord,
    export: fromDb((db) =>
      Effect.map(db.transfer.storedSettings(), (s) =>
        s ? [{ type: "settings" as const, ...s }] : [],
      ),
    ),
    import: ({ type: _, ...settings }) =>
      Effect.gen(function* () {
        return landing((yield* (yield* Database).transfer.importSettings(settings)).created);
      }),
  }),
] as const;

export type ImportCounts = Record<(typeof SECTIONS)[number]["count"], number>;
