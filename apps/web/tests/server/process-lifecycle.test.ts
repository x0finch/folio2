import type { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_SHUTDOWN_GRACE_MS } from "@/lib/server/jobs/constants";

// The production entry, `start`: it listens as soon as the database is migrated and the worker runs,
// and catches up on schedules (and the ref index check) in the background afterwards. Signals and
// crashes run one ordered shutdown: listener, schedules (catch-up included), assistant, worker
// (its grace cut so a claim is released before the deadline), after-response work, database, then exit.

const steps = vi.hoisted(() => [] as string[]);
const control = vi.hoisted(() => ({
  catchUp: { resolve: () => {} },
  workerGrace: -1,
  closeTakesMs: 0,
}));

vi.mock("@/lib/server/platform/database", async (original) => ({
  ...(await original<typeof import("@/lib/server/platform/database")>()),
  openDatabase: async () => {
    steps.push("open database");
  },
  closeDatabase: async () => {
    steps.push("close database");
  },
}));
vi.mock("@/lib/server/platform/after-response", async (original) => ({
  ...(await original<typeof import("@/lib/server/platform/after-response")>()),
  afterResponseSettled: async () => {
    steps.push("settle after-response work");
  },
}));
vi.mock("@/lib/server/jobs/worker", () => ({
  createJobWorker: () => ({
    wake: () => {},
    start: () => steps.push("start worker"),
    stop: async (graceMs: number) => {
      control.workerGrace = graceMs;
      steps.push("stop worker");
    },
  }),
}));
vi.mock("@/lib/server/platform/scheduler", () => ({
  createScheduler: () => {
    let pending = Promise.resolve();
    return {
      start: () => {
        steps.push("start scheduler");
        pending = new Promise<void>((resolve) => {
          control.catchUp.resolve = () => {
            control.catchUp.resolve = () => {};
            steps.push("caught up");
            resolve();
          };
        });
        return pending;
      },
      stop: async () => {
        steps.push("stop scheduler");
        control.catchUp.resolve();
        await pending;
      },
    };
  },
}));
vi.mock("@/lib/server/sync/ref-index", async (original) => ({
  ...(await original<typeof import("@/lib/server/sync/ref-index")>()),
  refreshStaleRefIndex: async () => {
    steps.push("ref index check");
  },
}));
vi.mock("@/lib/server/entry/log", () => ({ configureLogging: async () => {} }));
vi.mock("@/lib/server/assistant/host", () => ({
  ASSISTANT_TICK_MS: 1,
  makeAssistantHost: () => ({}),
}));
vi.mock("@/lib/server/platform/assistant", () => ({
  startAssistant: () => steps.push("start assistant"),
  stopAssistant: async () => {
    steps.push("stop assistant");
  },
}));
vi.mock("srvx", () => ({
  serve: () => ({
    url: "http://127.0.0.1:3000/",
    ready: async () => {
      steps.push("listening");
    },
    close: async (force?: boolean) => {
      if (force) return;
      vi.setSystemTime(Date.now() + control.closeTakesMs);
      steps.push("close listener");
    },
  }),
}));

const { start } = await import("@/lib/server/platform/process");

const EVENTS = ["SIGTERM", "SIGINT", "uncaughtException", "unhandledRejection"] as const;
type Event = (typeof EVENTS)[number];
let added: Map<Event, (...args: unknown[]) => void>;
let exit: ReturnType<typeof vi.spyOn>;

/** Starts the process and takes the listeners it installed, so a test calls them instead of signalling the test runner. */
const startProcess = async () => {
  const events = process as unknown as EventEmitter;
  const before = new Map(EVENTS.map((event) => [event, events.listeners(event)]));
  await start(() => new Response("ok"), { clientDir: "/nowhere", migrationsDir: "/nowhere" });
  added = new Map();
  for (const event of EVENTS) {
    const fresh = events.listeners(event).filter((l) => !before.get(event)?.includes(l));
    const [listener] = fresh;
    if (listener) added.set(event, listener as (...args: unknown[]) => void);
    for (const l of fresh) events.removeListener(event, l as () => void);
  }
};

const emit = (event: Event, ...args: unknown[]) => added.get(event)?.(...args);

// `vi.waitFor` would advance the faked clock, which the worker's grace is computed from.
const exited = async (): Promise<void> => {
  while (exit.mock.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(() => {
  steps.length = 0;
  Object.assign(control, { workerGrace: -1, closeTakesMs: 0 });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("DATABASE_URL", "pglite://memory");
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("folio.background")];
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});

afterEach(() => {
  exit.mockRestore();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("start", () => {
  it("a bad configuration stops start-up before the database opens or anything listens", async () => {
    vi.stubEnv("PORT", "70000");
    await expect(startProcess()).rejects.toThrow(/PORT/);
    expect(steps).toEqual([]);
  });

  it("listens before the schedule catch-up finishes; the ref index check runs after it", async () => {
    await startProcess();
    expect(steps).toEqual([
      "open database",
      "start worker",
      "start assistant",
      "start scheduler",
      "listening",
    ]);
    control.catchUp.resolve();
    await vi.waitFor(() => expect(steps.at(-1)).toBe("ref index check"));
    expect(steps.slice(-2)).toEqual(["caught up", "ref index check"]);
  });

  it("SIGTERM during catch-up: waits for it, skips the ref index check, stops in order, exits 0", async () => {
    await startProcess();
    steps.length = 0;
    emit("SIGTERM");
    await exited();
    expect(steps).toEqual([
      "close listener",
      "stop scheduler",
      "caught up",
      "stop assistant",
      "stop worker",
      "settle after-response work",
      "close database",
    ]);
    expect(exit).toHaveBeenCalledWith(0);
    expect(control.workerGrace).toBe(WORKER_SHUTDOWN_GRACE_MS);
  });

  it("an uncaught exception runs the same ordered stop once and exits 1; a later signal adds nothing", async () => {
    await startProcess();
    control.catchUp.resolve();
    await vi.waitFor(() => expect(steps.at(-1)).toBe("ref index check"));
    steps.length = 0;
    emit("uncaughtException", new Error("thrown from a timer"));
    emit("SIGTERM");
    await exited();
    expect(steps).toEqual([
      "close listener",
      "stop scheduler",
      "stop assistant",
      "stop worker",
      "settle after-response work",
      "close database",
    ]);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("an unhandled rejection also stops in order and exits 1", async () => {
    await startProcess();
    emit("unhandledRejection", new Error("nobody awaited this"));
    await exited();
    expect(steps.at(-1)).toBe("close database");
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("a slow drain shortens the worker's grace, leaving time to release its claim before the deadline", async () => {
    control.closeTakesMs = 25_000;
    await startProcess();
    emit("SIGTERM");
    await exited();
    // 35 s deadline - 25 s drain - 5 s kept for the claim release.
    expect(control.workerGrace).toBe(5_000);
  });
});
