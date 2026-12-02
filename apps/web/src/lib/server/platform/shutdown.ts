import { getLogger } from "@logtape/logtape";

const log = getLogger(["folio", "process"]);

/**
 * The whole shutdown, after which the process exits on its own. Fly kills at `kill_timeout` (45 s in
 * fly.toml) and docker-compose at `stop_grace_period` (45 s); both must stay above this.
 */
export const SHUTDOWN_DEADLINE_MS = 35_000;

export interface ShutdownSteps {
  /** Stops taking requests and lets open ones finish. */
  readonly stopListening: () => Promise<void>;
  /** Stops everything else in order; must be done by `deadlineAt` (epoch ms). */
  readonly stopBackground: (deadlineAt: number) => Promise<void>;
  readonly exit: (code: number) => void;
}

export interface Shutdown {
  /** An orderly stop (a signal); exits 0 unless a step fails. */
  readonly stop: (reason: string) => Promise<void>;
  /** A crash: logs `error`, then the same ordered stop, exiting 1. */
  readonly fail: (origin: string, error: unknown) => Promise<void>;
}

const errorFields = (error: unknown) =>
  error instanceof Error ? { error: error.message, stack: error.stack } : { error: String(error) };

/** One shutdown per process: later signals and crashes join the one already running. */
export const createShutdown = (steps: ShutdownSteps): Shutdown => {
  let running: Promise<void> | undefined;
  let exitCode = 0;
  let exited = false;

  const exit = (code: number) => {
    if (exited) return;
    exited = true;
    steps.exit(code);
  };

  const run = async (reason: string): Promise<void> => {
    log.info("shutting down", { reason });
    const deadlineAt = Date.now() + SHUTDOWN_DEADLINE_MS;
    const deadline = setTimeout(() => {
      log.error("shutdown deadline passed, exiting", { deadlineMs: SHUTDOWN_DEADLINE_MS });
      exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    try {
      await steps.stopListening();
      await steps.stopBackground(deadlineAt);
      log.info("stopped");
    } catch (err) {
      log.error("shutdown failed", errorFields(err));
      exitCode = 1;
    } finally {
      clearTimeout(deadline);
    }
    exit(exitCode);
  };

  const stop = (reason: string): Promise<void> => {
    running ??= run(reason);
    return running;
  };

  return {
    stop,
    fail: (origin, error) => {
      log.fatal("process crashed", { origin, ...errorFields(error) });
      exitCode = 1;
      return stop(origin);
    },
  };
};

type ProcessEvents = Pick<NodeJS.Process, "once" | "on">;

/** SIGTERM / SIGINT stop the process; an uncaught exception or unhandled rejection crashes it, in order. */
export const watchProcess = (target: ProcessEvents, shutdown: Shutdown): void => {
  target.once("SIGTERM", () => void shutdown.stop("SIGTERM"));
  target.once("SIGINT", () => void shutdown.stop("SIGINT"));
  // `on`, not `once`: a second crash during shutdown must be logged, not kill the process mid-way.
  target.on("uncaughtException", (error) => void shutdown.fail("uncaughtException", error));
  target.on("unhandledRejection", (reason) => void shutdown.fail("unhandledRejection", reason));
};
