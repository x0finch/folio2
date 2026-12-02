import type { Job } from "@/lib/server/jobs/registry";
import { sql } from "./database";

// The `jobs` table as tests look at it. Nothing claims jobs here (no worker runs), so what was
// enqueued through the production queue stays readable.

export const clearJobs = async (): Promise<void> => {
  await sql("DELETE FROM jobs");
};

/** Live jobs in the order they were enqueued. */
export const queuedJobs = async (): Promise<Job[]> =>
  (await sql<{ body: string }>("SELECT body FROM jobs WHERE dead_at IS NULL ORDER BY id")).map(
    (row) => JSON.parse(row.body) as Job,
  );
