import { GlobalDatabase } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { Effect } from "effect";
import { serve } from "srvx";
import { ASSISTANT_TICK_MS, makeAssistantHost } from "@/lib/server/assistant/host";
import { refreshStaleRefIndex, runCron } from "@/lib/server/entry/cron";
import { configureLogging } from "@/lib/server/entry/log";
import { SCHEDULES } from "@/lib/server/entry/schedules";
import { WORKER_SHUTDOWN_GRACE_MS } from "@/lib/server/jobs/constants";
import { abandonMessage, consumeMessage } from "@/lib/server/jobs/consume";
import { databaseJobStore } from "@/lib/server/jobs/store";
import { createJobWorker } from "@/lib/server/jobs/worker";
import { runAtEdge, withGlobalDb } from "@/lib/server/runtime";
import { afterResponseSettled } from "./after-response";
import { startAssistant, stopAssistant } from "./assistant";
import { config, validateConfig } from "./config";
import { closeDatabase, openDatabase } from "./database";
import { connectWorker } from "./job-queue";
import { createScheduler } from "./scheduler";
import { createStaticFiles } from "./static-files";

// The process: database, background worker, assistant host, schedules and the HTTP listener, started and stopped
// together. The web side and the worker meet only in the database and in `connectWorker`.
const log = getLogger(["folio", "process"]);

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "0.0.0.0";
/** How long open requests get to finish before their connections are closed. */
const HTTP_DRAIN_MS = 10_000;

interface Background {
  stop(): Promise<void>;
}

const tickLedger = {
  lastTick: (schedule: string) =>
    Effect.runPromise(
      withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.schedules.lastTick(schedule))),
    ),
  advance: (schedule: string, tick: number) =>
    Effect.runPromise(
      withGlobalDb(Effect.flatMap(GlobalDatabase, (db) => db.schedules.advance(schedule, tick))),
    ),
};

const startBackground = async (migrationsDir?: string): Promise<Background> => {
  validateConfig();
  await configureLogging();
  await openDatabase(migrationsDir);

  const worker = createJobWorker(databaseJobStore(), {
    consume: (message, signal) => runAtEdge(consumeMessage(message), signal),
    abandon: (message, reason) => runAtEdge(abandonMessage(message, reason)),
  });
  connectWorker(worker.wake);
  worker.start();
  startAssistant(makeAssistantHost(), ASSISTANT_TICK_MS);

  const scheduler = createScheduler(SCHEDULES, tickLedger, (schedule, cron) =>
    runCron(schedule.name, cron),
  );
  await scheduler.start();
  await refreshStaleRefIndex();

  return {
    stop: async () => {
      await scheduler.stop();
      await stopAssistant();
      await worker.stop(WORKER_SHUTDOWN_GRACE_MS);
      await afterResponseSettled();
      await closeDatabase();
    },
  };
};

// Kept on `globalThis`: the dev server re-evaluates this module on every server-side edit, and a
// second worker next to the first would be the old code still running.
const SLOT = Symbol.for("folio.background");
const slot = globalThis as { [SLOT]?: Promise<Background> };

/** Starts the database, worker and schedules once per process; later calls wait for the same start. */
export const ensureBackground = (migrationsDir?: string): Promise<Background> => {
  slot[SLOT] ??= startBackground(migrationsDir);
  return slot[SLOT];
};

export interface StartOptions {
  /** The client build (`dist/client`). */
  readonly clientDir: string;
  /** The migration files shipped with the build (`dist/migrations`). */
  readonly migrationsDir: string;
}

/**
 * The production entry: migrate, start the worker and schedules, then listen. SIGTERM / SIGINT stop
 * taking requests, let the running job finish (or release it), and close the pool.
 */
export async function start(
  handle: (request: Request) => Response | Promise<Response>,
  options: StartOptions,
): Promise<void> {
  const background = await ensureBackground(options.migrationsDir);
  const staticFile = createStaticFiles(options.clientDir);

  const server = serve({
    port: config("PORT") ?? DEFAULT_PORT,
    hostname: config("HOST") ?? DEFAULT_HOST,
    silent: true,
    // Signals are handled below: the worker and the pool must stop in order, after the listener.
    gracefulShutdown: false,
    fetch: async (request) => (await staticFile(request)) ?? handle(request),
  });
  await server.ready();
  log.info("listening", { url: server.url });

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    const forceClose = setTimeout(() => void server.close(true), HTTP_DRAIN_MS);
    try {
      await server.close();
      await background.stop();
      log.info("stopped");
    } catch (err) {
      log.error("shutdown failed", { error: err instanceof Error ? err.message : String(err) });
      process.exitCode = 1;
    } finally {
      clearTimeout(forceClose);
    }
    process.exit();
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}
