import { Effect } from "effect";
import { z } from "zod";
import { DecimalNumber, NOT_POSITIVE_AMOUNT } from "@/lib/server/decimal-input";
import { addManualActivities } from "@/lib/server/manual/store";
import { refillManualPrices } from "@/lib/server/prices/daily";
import { serverFn } from "@/lib/server/server-fn";
import { OccurredAt } from "./occurred-at";

export const ActivityKind = z.enum(["add", "reduce", "set"]);

// An Adjust may set a holding to 0 (sold or lost all of it, history kept); Increase and Reduce must move it.
const BatchDraftInput = z
  .object({
    token: z.object({
      symbol: z.string().trim().min(1),
      unitPrice: DecimalNumber,
      // Opaque picker ticket; decoded in ../manual/store, where an invalid one means "not picked".
      ticket: z.string().trim().min(1).nullish(),
    }),
    kind: ActivityKind,
    amount: DecimalNumber,
    occurredAt: OccurredAt,
    price: DecimalNumber.nullish(),
    fee: DecimalNumber.nullish(),
    memo: z.string().trim().nullish(),
  })
  .superRefine((d, ctx) => {
    if (d.kind !== "set" && d.amount === 0) ctx.addIssue(NOT_POSITIVE_AMOUNT);
  });

export const CreateActivitiesInput = z.object({
  accountId: z.string().min(1),
  drafts: z.array(BatchDraftInput).min(1),
});

// Atomic batch, rejected whole on oversell.
export const handleCreateManualActivities = Effect.fn("createManualActivities")(function* (data: {
  accountId: string;
  drafts: Parameters<typeof addManualActivities>[1];
}) {
  const result = yield* addManualActivities(data.accountId, data.drafts);
  return result;
});

// Queues a targeted `daily-prices` refill so new tokens' history needn't wait for the next hour.
export const handleCreateManualActivitiesAndRefill = serverFn("createManualActivities")(function* (
  data: Parameters<typeof handleCreateManualActivities>[0],
) {
  const result = yield* handleCreateManualActivities(data);
  if (result.ok) yield* refillManualPrices(data.accountId);
  return result;
});
