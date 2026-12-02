import { Database } from "@folio/db";
import { z } from "zod";
import { accountsInView } from "@/lib/core/accounts-in-view";
import { historyResolution } from "@/lib/core/history-range";
import type { TokenValueHistoryRaw } from "@/lib/core/portfolio";
import { scopedMembership } from "@/lib/server/portfolio/scope";
import { serverFn } from "@/lib/server/server-fn";

export const TokenValueHistoryInput = z.object({
  key: z.string().min(1),
  portfolioId: z.string().optional(),
  since: z.number().int().nonnegative().optional(),
  range: z.enum(["7d", "30d", "1y", "all"]).optional(),
});

// Per-account spot value history of one holding (token_id) in the window. Identity is frozen into snapshot
// rows, so no server-side identity aggregation. Totals and caps are done in SQL (bounded rows per account per
// bucket); the browser rebuilds and downsamples (`tokenValueHistoryFromRaw`).
export const handleGetTokenValueHistory = serverFn("getTokenValueHistory")(function* (
  data: z.infer<typeof TokenValueHistoryInput>,
) {
  const db = yield* Database;
  const { selectedId, defaultId, accounts, memberships } = yield* scopedMembership(
    data.portfolioId,
  );
  // The same accounts as the holding value above the chart: archived ones are left out entirely,
  // unlike the portfolio curve, because the drawer's number excludes them.
  const accountIds = accountsInView(accounts, memberships, selectedId, defaultId).map((a) => a.id);
  const resolution = historyResolution({ range: data.range, since: data.since });
  const rows = yield* db.snapshots.listTokenValueTotals(
    data.key,
    accountIds,
    data.since,
    resolution === "hourly" ? "snapshot" : resolution === "daily" ? "day" : "sampled",
  );
  return { rows, sampled: resolution === "sampled" } satisfies TokenValueHistoryRaw;
});
