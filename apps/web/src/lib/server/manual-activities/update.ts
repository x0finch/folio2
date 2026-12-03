import { Database } from "@folio/db";
import { Effect } from "effect";
import { z } from "zod";
import { DecimalNumber, NOT_POSITIVE_AMOUNT } from "@/lib/server/decimal-input";
import { editManualActivity } from "@/lib/server/manual/store";
import { refillManualPrices } from "@/lib/server/prices/daily";
import { serverFn } from "@/lib/server/server-fn";
import { ActivityKind } from "./create";
import { OccurredAt } from "./occurred-at";

export const UpdateActivityInput = z.object({
  activityId: z.string().min(1),
  // A zero amount needs the patch to say it is an Adjust: the form always sends the kind.
  patch: z
    .object({
      kind: ActivityKind.optional(),
      amount: DecimalNumber.optional(),
      price: DecimalNumber.nullish(),
      fee: DecimalNumber.nullish(),
      occurredAt: OccurredAt.optional(),
      memo: z.string().trim().nullish(),
    })
    .superRefine((p, ctx) => {
      if (p.amount === 0 && p.kind !== "set") ctx.addIssue(NOT_POSITIVE_AMOUNT);
    }),
});

export const handleUpdateManualActivity = Effect.fn("updateManualActivity")(function* (data: {
  activityId: string;
  patch: Parameters<typeof editManualActivity>[1];
}) {
  const result = yield* editManualActivity(data.activityId, data.patch);
  return result;
});

// Queues a `daily-prices` refill: a date edit can move the first activity earlier than backfilled.
export const handleUpdateManualActivityAndRefill = serverFn("updateManualActivity")(function* (
  data: Parameters<typeof handleUpdateManualActivity>[0],
) {
  const result = yield* handleUpdateManualActivity(data);
  if (result.ok) {
    const { accountId } = yield* (yield* Database).manual.activityOwner(data.activityId);
    yield* refillManualPrices(accountId);
  }
  return result;
});
