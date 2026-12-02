import type { ConnectorId } from "@folio/connectors";
import { type AccountSafe, Database, type DbRequest } from "@folio/db";
import type { Oracle } from "@folio/oracle";
import { getLogger } from "@logtape/logtape";
import { Effect } from "effect";
import { z } from "zod";
import { isManual } from "@/lib/core/manual";
import { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { sealCreds } from "@/lib/server/creds";
import type { AppError } from "@/lib/server/errors";
import { createManualAccount } from "@/lib/server/manual/store";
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

    const account = yield* isManual(connectorId)
      ? createManualAccount(label, values.tokens, portfolioId)
      : Effect.gen(function* () {
          const creds = yield* Effect.promise(() =>
            raw2sealed(connectors.specs, connectorId, values),
          );
          return yield* (yield* Database).accounts.create({
            connectorId,
            label,
            creds,
            portfolioId,
          });
        });
    log.info("account created", { connectorId, accountId: account.id });
    return account;
  });

export const CreateAccountInput = z.object({
  connectorId: z.string().min(1),
  label: z.string().trim().min(1, "label is required"),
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
