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
import { createShutdown, watchProcess } from "./shutdown";
import { createStaticFiles } from "./static-files";

// The process: database, background worker, assistant host, schedules and the HTTP listener, started and stopped
// together. The web side and the worker meet only in the database and in `connectWorker`.
const log = getLogger(["folio", "process"]);

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "0.0.0.0";
/** How long open requests get to finish before their connections are closed. */
const HTTP_DRAIN_MS = 10_000;
/** Kept back from the worker's grace so an interrupted job's claim is released before the shutdown deadline. */
const CLAIM_RELEASE_MS = 5_000;

interface Background {
  /** Stops everything in order; the running job is cut off in time to release its claim by `deadlineAt`. */
  stop(deadlineAt: number): Promise<void>;
}

const workerGraceUntil = (deadlineAt: number): number =>
  Math.max(0, Math.min(WORKER_SHUTDOWN_GRACE_MS, deadlineAt - CLAIM_RELEASE_MS - Date.now()));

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
  // Not awaited: catch-up runs and the ref index check must not hold up listening (Fly's health-check grace).
  let stopping = false;
  const catchUp = scheduler
    .start()
    .then(() => (stopping ? undefined : refreshStaleRefIndex()))
    .catch((err: unknown) => {
      log.error("start-up catch-up failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return {
    stop: async (deadlineAt) => {
      stopping = true;
      await scheduler.stop();
      await catchUp;
      await stopAssistant();
      await worker.stop(workerGraceUntil(deadlineAt));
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
 * The production entry: migrate, start the worker, listen, then catch up on schedules. SIGTERM /
 * SIGINT stop taking requests, let the running job finish (or release it), and close the pool; an
 * uncaught exception or unhandled rejection does the same and exits 1. Past `SHUTDOWN_DEADLINE_MS`
 * the process exits regardless.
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

  const shutdown = createShutdown({
    stopListening: async () => {
      const forceClose = setTimeout(() => void server.close(true), HTTP_DRAIN_MS);
      try {
        await server.close();
      } finally {
        clearTimeout(forceClose);
      }
    },
    stopBackground: (deadlineAt) => background.stop(deadlineAt),
    exit: (code) => process.exit(code),
  });
  watchProcess(process, shutdown);
}
