import { env } from "cloudflare:workers";
import { Effect } from "effect";
import type { JobQueue } from "@/lib/server/jobs/queue";

/** Single runner instance; all users' jobs share one line. */
const JOB_RUNNER_NAME = "jobs";

const runner = () => env.JOB_RUNNER.get(env.JOB_RUNNER.idFromName(JOB_RUNNER_NAME));

// Send failures are defects: a cron that couldn't enqueue should fail loudly. One RPC per batch.
export const runnerQueue: JobQueue["Service"] = {
  send: (batch) => Effect.promise(() => runner().enqueue(batch)),
  poke: Effect.promise(() => runner().poke()),
};
