import { sql } from "drizzle-orm";
import { rows } from "./harness";

// Bulk fixtures written with SQL: thousands of snapshots through `write` would take minutes.

/** `count` snapshots per account, numbered from `from`: taken_at = start + i * stepMs, total = value(i) as SQL over `n.i`. */
export const seedSnapshots = (input: {
  accountIds: readonly string[];
  from: number;
  to: number;
  start: number;
  stepMs: number;
  totalUsd: string;
}): Promise<unknown> =>
  rows(sql`
    insert into snapshots (id, account_id, taken_at, total_usd)
    select a.id || '-' || n.i, a.id, ${input.start}::bigint + n.i * ${input.stepMs}::bigint, ${sql.raw(input.totalUsd)}
    from unnest(array[${sql.join(
      input.accountIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) as a(id), generate_series(${input.from}::bigint, ${input.to}::bigint - 1) as n(i)`);

/**
 * Rebuilds the whole daily rollup from the snapshots, by definition: open = earliest, close = latest
 * (the later write wins a tie), min / max = extreme total with the earliest time on ties. Independent of
 * the write path, which the tests compare it against.
 */
export const rebuildDailyTotals = async (): Promise<void> => {
  await rows(sql`delete from account_daily_totals`);
  await rows(sql`
    insert into account_daily_totals
      (account_id, day, open_usd, open_at, min_usd, min_at, max_usd, max_at, close_usd, close_at)
    select account_id, day,
      max(total_usd) filter (where o = 1), max(taken_at) filter (where o = 1),
      max(total_usd) filter (where mn = 1), max(taken_at) filter (where mn = 1),
      max(total_usd) filter (where mx = 1), max(taken_at) filter (where mx = 1),
      max(total_usd) filter (where c = 1), max(taken_at) filter (where c = 1)
    from (
      select account_id, day, taken_at, total_usd,
        row_number() over (partition by account_id, day order by taken_at, seq) as o,
        row_number() over (partition by account_id, day order by total_usd, taken_at, seq) as mn,
        row_number() over (partition by account_id, day order by total_usd desc, taken_at, seq) as mx,
        row_number() over (partition by account_id, day order by taken_at desc, seq desc) as c
      from (
        select account_id, taken_at / 86400000 * 86400000 as day, taken_at, total_usd, seq
        from snapshots
      ) s
    ) ranked
    group by account_id, day`);
};
