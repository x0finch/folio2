import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { runCron } from "./lib/server/entry/cron";
import { serveRequest } from "./lib/server/entry/serve";

// Cloudflare worker entry: wraps TanStack's fetch and adds scheduled() (cron fires only scheduled,
// never fetch). The JobRunner Durable Object must be a named export of the main module.

// Must match the first entry of triggers.crons in wrangler.jsonc: Workers can only branch on the
// controller.cron string.
const DAILY_CRON = "0 23 * * *";

const serverEntry = createServerEntry({
  fetch: (request) => serveRequest(request, (req) => handler.fetch(req)),
});

export default {
  ...serverEntry,

  // One scheduled() for both crons, branching on controller.cron.
  async scheduled(controller: ScheduledController, _env: Cloudflare.Env, ctx: ExecutionContext) {
    ctx.waitUntil(runCron(controller.cron === DAILY_CRON ? "daily" : "sweep", controller.cron));
  },
};

export { JobRunner } from "./lib/server/platform/job-runner";
