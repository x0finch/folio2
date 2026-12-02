import { dailyPricesJob } from "@/lib/server/prices/daily";
import { pricesJob } from "@/lib/server/prices/job";
import { pruneNotesJob } from "@/lib/server/sync/note-retention";
import { catalogueJob, defiLogosJob, fxJob, platformsJob } from "@/lib/server/sync/reference";
import { AFTER_SYNC_DELAY_MS } from "./constants";
import { type Enqueued, jobOf } from "./queue";

// Freshness is gated in the handler, not the schedule: a schedule stays a list of users and an
// insert, and an extra no-op job is cheap. Frequency follows how fast data changes, not TTL:
// hourly with sync for prices / fx / platforms / defi-logos, daily for catalogue and prune-notes.

/** Snapshot readers are delayed until after the user's `sync-account`. */
export const hourlyUserJobs = (userId: string): Enqueued[] => [
  jobOf(pricesJob, { userId }),
  jobOf(dailyPricesJob, { userId }),
  jobOf(fxJob, { userId }),
  jobOf(platformsJob, { userId }, { delayMs: AFTER_SYNC_DELAY_MS }),
  jobOf(defiLogosJob, { userId }, { delayMs: AFTER_SYNC_DELAY_MS }),
];

export const dailyUserJobs = (userId: string): Enqueued[] => [
  jobOf(pruneNotesJob, { userId }),
  jobOf(catalogueJob, { userId }),
];
