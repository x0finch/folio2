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
import { sealCreds } from "@/lib/server/creds";
import { readTypedDecimal } from "@/lib/server/decimal-input";
import type { AppError } from "@/lib/server/errors";
import { createManualAccount } from "@/lib/server/manual/store";
import { NameInput } from "@/lib/server/name-input";
import { config } from "@/lib/server/platform/config";
import { refillManualPrices } from "@/lib/server/prices/daily";
import { serverFn } from "@/lib/server/server-fn";
import { loadPeers, twinIn } from "./twins";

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
    if (isManual(connectorId)) yield* refuseBadOpening(values.tokens);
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
 * The manual form's first holding, field by field, so the refusal names the quantity or the price and
 * says what is wrong with it. A holding opens with more than 0; a price of 0 means "no price yet".
 * A shape the form never sends is left to the connector's validator.
 */
const refuseBadOpening = (tokens: string | undefined): Effect.Effect<void, InvalidInput> => {
  let first: unknown;
  try {
    first = (JSON.parse(tokens ?? "") as unknown[])[0];
  } catch {
    return Effect.void;
  }
  if (typeof first !== "object" || first === null) return Effect.void;
  const opening = first as Record<string, unknown>;
  const amount = readTypedDecimal(opening.amount, false);
  if (!amount.ok) {
    return Effect.fail(
      new InvalidInput({ what: "amount", why: amount.why, code: amount.code, field: "amount" }),
    );
  }
  const price = readTypedDecimal(opening.unitPrice, true);
  if (!price.ok) {
    return Effect.fail(
      new InvalidInput({
        what: "unit price",
        why: price.why,
        code: price.code,
        field: "unitPrice",
      }),
    );
  }
  return Effect.void;
};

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
    const { defaultId, peers } = yield* loadPeers();
    const target = portfolioId ?? defaultId;

    const name = wanted.label.trim().toLowerCase();
    const sameName = peers.find(
      (r) =>
        r.archivedAt == null && r.portfolioId === target && r.label.trim().toLowerCase() === name,
    );
    if (sameName) {
      return yield* new InvalidInput({
        what: "account",
        why: `name already used in this portfolio: ${sameName.label}`,
        code: "duplicateName",
        field: "label",
        params: { name: sameName.label },
      });
    }

    const twin = twinIn(peers, target, wanted);
    if (twin) return yield* duplicateAccount(twin.label);
  });

/** The refusal of a second account on a wallet or key the portfolio already holds. */
export const duplicateAccount = (twinLabel: string): InvalidInput =>
  new InvalidInput({
    what: "account",
    why: `already in this portfolio as ${twinLabel}`,
    code: "duplicateAccount",
    params: { name: twinLabel },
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
