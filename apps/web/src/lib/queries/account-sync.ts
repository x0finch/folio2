import type { QueryClient } from "@tanstack/react-query";
import { JOB_DEFAULT_MAX_ATTEMPTS, SYNC_ROUND_TTL_MS } from "@/lib/server/jobs/constants";
import { syncAccount } from "@/lib/server/sync";
import type { SyncAccountStart } from "@/lib/server/sync/run";
import type { SyncRoundView } from "@/lib/server/sync/status";
import { POLL_INTERVAL } from "./constants";
import { syncKeys } from "./keys";
import { syncRoundQuery } from "./sync-round";

// `syncAccount` only enqueues the account into its portfolio's round (the worker fetches with its
// retries; the request returns at once), so the result is read back from that round. Known skips
// come back directly in the same outcome shape.

export type AccountSyncOutcome = Extract<SyncAccountStart, { queued: false }>["result"];

/** Slack for polling on top of the server's own bound. */
const ACCOUNT_SYNC_TIMEOUT_MARGIN_MS = 60_000;

/**
 * Backstop only: a round whose job stops renewing it reads "interrupted" after `SYNC_ROUND_TTL_MS`,
 * which ends the wait first. Outlasts that for every attempt of the job, so a live round is never
 * given up on early.
 */
export const ACCOUNT_SYNC_TIMEOUT_MS =
  JOB_DEFAULT_MAX_ATTEMPTS * SYNC_ROUND_TTL_MS + ACCOUNT_SYNC_TIMEOUT_MARGIN_MS;

/**
 * `null` = not settled yet. A missing or replaced round → skipped (results were overwritten, data
 * is stored). Interrupted before its turn → failed. Still pending after the round finished → skipped
 * (archived or deleted mid-round).
 */
export function accountOutcomeIn(
  view: SyncRoundView | null,
  roundId: string,
  accountId: string,
): AccountSyncOutcome | null {
  if (view == null || view.roundId !== roundId) return { accountId, ok: false, skipped: true };
  switch (view.statuses[accountId]) {
    case "synced":
      return { accountId, ok: true };
    case "needs-keys":
      return { accountId, ok: false, skipped: true, skipReason: "missing-credentials" };
    case "skipped":
      return { accountId, ok: false, skipped: true };
    case "failed":
      return {
        accountId,
        ok: false,
        failure: view.failed.find((f) => f.accountId === accountId)?.failure,
      };
    default:
      if (view.state === "running") return null;
      if (view.state === "interrupted") return { accountId, ok: false };
      return { accountId, ok: false, skipped: true };
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Seeds the round cache with the start response (cancelling the in-flight read first) so the header
 * pill starts at once. Rejects only if starting fails; a failed sync is `ok: false`.
 */
export async function syncAccountAndWait(
  queryClient: QueryClient,
  accountId: string,
  opts: { pollMs?: number; timeoutMs?: number } = {},
): Promise<AccountSyncOutcome> {
  const start = await syncAccount({ data: { accountId } });
  if (!start.queued) return start.result;
  const { portfolioId, roundId } = start;
  await queryClient.cancelQueries({ queryKey: syncKeys.round(portfolioId) });
  queryClient.setQueryData(syncKeys.round(portfolioId), start.round);

  const pollMs = opts.pollMs ?? POLL_INTERVAL.syncRound;
  const deadline = Date.now() + (opts.timeoutMs ?? ACCOUNT_SYNC_TIMEOUT_MS);
  let view: SyncRoundView | null = start.round;
  for (;;) {
    const outcome = accountOutcomeIn(view, roundId, accountId);
    if (outcome) return outcome;
    if (Date.now() >= deadline) return { accountId, ok: false };
    await sleep(pollMs);
    view = await queryClient.fetchQuery({ ...syncRoundQuery(portfolioId), staleTime: 0 });
  }
}
