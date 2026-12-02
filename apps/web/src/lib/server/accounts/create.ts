import type { ConnectorId } from "@folio/connectors";
import {
  type AccountSafe,
  Database,
  type DbRequest,
  InvalidInput,
  inOneTransaction,
} from "@folio/db";
import type { Oracle } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Effect } from "effect";
import { z } from "zod";
import { isManual } from "@/lib/core/manual";
import { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { readStoredCreds, sealCreds } from "@/lib/server/creds";
import type { AppError } from "@/lib/server/errors";
import { createManualAccount } from "@/lib/server/manual/store";
import { NameInput } from "@/lib/server/name-input";
import { config } from "@/lib/server/platform/config";
import { refillManualPrices } from "@/lib/server/prices/daily";
import { serverFn } from "@/lib/server/server-fn";

const log = getLogger(["folio", "web", "accounts"]);

// Seals per field type: only `secret` fields are encrypted. SECRETS_KEY stays in the app layer.
const raw2sealed = async (
  specs: ConnectorRegistry["Service"]["specs"],
  connectorId: ConnectorId,
  values: Record<string, string>,
) => JSON.stringify(await sealCreds(specs[connectorId] ?? [], values, config("SECRETS_KEY")));

// Without `portfolioId` the account goes into the default portfolio.
export const createAccountFor = (
  connectorId: ConnectorId,
  label: string,
  rawValues: Record<string, string>,
  portfolioId?: string,
): Effect.Effect<AccountSafe, AppError, ConnectorRegistry | Database | Oracle | DbRequest> =>
  Effect.gen(function* () {
    const connectors = yield* ConnectorRegistry;
    // Blank optional fields become absent; blank required ones fail validation.
    const values = Object.fromEntries(Object.entries(rawValues).filter(([, v]) => v !== ""));
    yield* connectors.validate(connectorId, values, { liveness: true, label });
    const creds = isManual(connectorId)
      ? undefined
      : yield* Effect.promise(() => raw2sealed(connectors.specs, connectorId, values));

    // Check and insert in one transaction under the user's lock, so a double submit sees the first row.
    const account = yield* inOneTransaction(
      Effect.gen(function* () {
        yield* refuseTwin(
          { connectorId, label, identity: connectors.identity(connectorId, values) },
          portfolioId,
        );
        return yield* creds === undefined
          ? createManualAccount(label, values.tokens, portfolioId)
          : (yield* Database).accounts.create({ connectorId, label, creds, portfolioId });
      }),
    );
    log.info("account created", { connectorId, accountId: account.id });
    return account;
  });

/**
 * One portfolio may not hold the same wallet or key twice (its money would count twice), nor two
 * active accounts with one name (that is a double submit, and two such rows can't be told apart).
 * Archived accounts count toward neither; another portfolio is a separate view and may.
 */
const refuseTwin = (
  wanted: { connectorId: string; label: string; identity: string | undefined },
  portfolioId: string | undefined,
): Effect.Effect<void, InvalidInput, ConnectorRegistry | Database | DbRequest> =>
  Effect.gen(function* () {
    const db = yield* Database;
    const connectors = yield* ConnectorRegistry;
    const defaultId = (yield* db.portfolios.ensureDefault()).id;
    const target = portfolioId ?? defaultId;
    const rows = yield* db.accounts.listWithPortfolio();
    const peers = rows.filter(
      (r) => r.archivedAt == null && (r.portfolioId ?? defaultId) === target,
    );

    const name = wanted.label.trim().toLowerCase();
    const sameName = peers.find((r) => r.label.trim().toLowerCase() === name);
    if (sameName) {
      return yield* new InvalidInput({
        what: "account",
        why: `name already used in this portfolio: ${sameName.label}`,
        code: "duplicateName",
        field: "label",
        params: { name: sameName.label },
      });
    }

    if (wanted.identity === undefined) return;
    const raw = new Map((yield* db.accounts.listRawCreds()).map((r) => [r.id, r.creds]));
    const twin = peers.find(
      (r) =>
        r.connectorId === wanted.connectorId &&
        connectors.identity(r.connectorId, readStoredCreds(raw.get(r.id)) ?? {}) ===
          wanted.identity,
    );
    if (twin) {
      return yield* new InvalidInput({
        what: "account",
        why: `already in this portfolio as ${twin.label}`,
        code: "duplicateAccount",
        params: { name: twin.label },
      });
    }
  });

export const CreateAccountInput = z.object({
  connectorId: z.string().min(1),
  label: NameInput,
  values: z.record(z.string(), z.string().trim()),
  portfolioId: z.string().min(1).optional(),
});

export const handleCreateAccount = Effect.fn("createAccount")(function* (
  data: z.infer<typeof CreateAccountInput>,
) {
  return yield* createAccountFor(
    data.connectorId as ConnectorId,
    data.label,
    data.values,
    data.portfolioId,
  );
});

// Manual accounts get a targeted daily-prices refill so the first token's history needn't wait
// for the next hourly run.
export const handleCreateAccountAndRefill = serverFn("createAccount")(function* (
  data: z.infer<typeof CreateAccountInput>,
) {
  const account = yield* handleCreateAccount(data);
  if (isManual(account.connectorId)) yield* refillManualPrices(account.id);
  return account;
});
