import { Database, type DbRequest, InvalidInput, inOneTransaction, NotFound } from "@folio/db";
import { Effect } from "effect";
import { z } from "zod";
import { handleArchiveAccount } from "@/lib/server/accounts/archive";
import { handleRemoveAccount } from "@/lib/server/accounts/remove";
import { loadPeers, twinIn } from "@/lib/server/accounts/twins";
import type { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { serverFn } from "@/lib/server/server-fn";

// Deleting a portfolio returns its accounts to the default. One the default already holds (the same
// wallet or key, allowed in two portfolios) would count twice there, so it is not moved silently:
// the user archives or deletes it with the portfolio, or keeps the portfolio.

export interface DeletePlan {
  readonly defaultName: string;
  /** Accounts that would duplicate one already in the default, with the name of that one. */
  readonly twins: readonly {
    readonly id: string;
    readonly label: string;
    readonly twinOf: string;
  }[];
}

const planDelete = (
  portfolioId: string,
): Effect.Effect<DeletePlan, NotFound, ConnectorRegistry | Database | DbRequest> =>
  Effect.gen(function* () {
    const portfolios = yield* (yield* Database).portfolios.list();
    if (!portfolios.some((p) => p.id === portfolioId)) {
      return yield* new NotFound({ entity: "portfolio", id: portfolioId });
    }
    const { defaultId, peers } = yield* loadPeers();
    const twins = peers.flatMap((p) => {
      if (p.portfolioId !== portfolioId || p.archivedAt != null) return [];
      const twin = twinIn(peers, defaultId, p);
      return twin ? [{ id: p.id, label: p.label, twinOf: twin.label }] : [];
    });
    const defaultName = portfolios.find((p) => p.id === defaultId)?.name ?? "";
    return { defaultName, twins };
  });

export const PlanDeletePortfolioInput = z.object({ portfolioId: z.string().min(1) });

export const handlePlanDeletePortfolio = serverFn("planDeletePortfolio")(function* (
  data: z.infer<typeof PlanDeletePortfolioInput>,
) {
  return yield* planDelete(data.portfolioId);
});

export const DeletePortfolioInput = z.object({
  portfolioId: z.string().min(1),
  /** What becomes of accounts the default already holds; required when there are any. */
  twins: z.enum(["archive", "delete"]).optional(),
});

export const handleDeletePortfolio = serverFn("deletePortfolio")(function* (
  data: z.infer<typeof DeletePortfolioInput>,
) {
  yield* inOneTransaction(
    Effect.gen(function* () {
      const { twins } = yield* planDelete(data.portfolioId);
      if (twins.length > 0 && data.twins === undefined) {
        return yield* new InvalidInput({
          what: "portfolio",
          why: `the default portfolio already holds ${twins.map((t) => t.twinOf).join(", ")}`,
        });
      }
      for (const twin of twins) {
        yield* data.twins === "delete"
          ? handleRemoveAccount({ accountId: twin.id })
          : handleArchiveAccount({ accountId: twin.id, archived: true });
      }
      yield* (yield* Database).portfolios.remove(data.portfolioId);
    }),
  );
  return { ok: true as const };
});
