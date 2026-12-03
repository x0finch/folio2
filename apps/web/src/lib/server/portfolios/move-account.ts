import { Database, inOneTransaction } from "@folio/db";
import { Effect } from "effect";
import { z } from "zod";
import { duplicateAccount } from "@/lib/server/accounts/create";
import { loadPeers, twinIn } from "@/lib/server/accounts/twins";
import { NameInput } from "@/lib/server/name-input";
import { serverFn } from "@/lib/server/server-fn";

// Exactly one of portfolioId / newName is required (enforced by the refine).
export const MoveAccountInput = z
  .object({
    accountId: z.string().min(1),
    portfolioId: z.string().min(1).optional(),
    newName: NameInput.optional(),
  })
  .refine((v) => v.portfolioId != null || v.newName != null, {
    message: "portfolioId or newName required",
  });

export const handleMoveAccountToPortfolio = serverFn("moveAccountToPortfolio")(function* (
  data: z.infer<typeof MoveAccountInput>,
) {
  const store = (yield* Database).portfolios;
  if (data.newName) {
    return { portfolioId: (yield* store.createWithAccount(data.accountId, data.newName)).id };
  }
  // biome-ignore lint/style/noNonNullAssertion: the refine above guarantees portfolioId or newName
  const targetId = data.portfolioId!;
  // The same rule as adding one: a portfolio never holds one wallet or key twice.
  yield* inOneTransaction(
    Effect.gen(function* () {
      const { peers } = yield* loadPeers();
      const moving = peers.find((p) => p.id === data.accountId);
      const twin =
        moving && moving.archivedAt == null ? twinIn(peers, targetId, moving) : undefined;
      if (twin) return yield* duplicateAccount(twin.label);
      yield* (yield* Database).portfolios.assignAccount(data.accountId, targetId);
    }),
  );
  return { portfolioId: targetId };
});
