import { Brain, MESSAGE } from "@folio/bot";
import { Effect, Layer } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeAssistantHost } from "@/lib/server/assistant/host";
import { startAssistant, stopAssistant } from "@/lib/server/platform/assistant";
import { SHUTDOWN_DEADLINE_MS } from "@/lib/server/platform/shutdown";
import { sql } from "../_kit/database";
import { freshUser } from "../_kit/user";
import { enableAssistant } from "./_rig";

// The process starts the assistant host after the worker and stops it before the database closes;
// stopping cuts a brain call in flight, which the kernel then counts as a spent attempt.

const steps = vi.hoisted(() => [] as string[]);

vi.mock("@/lib/server/platform/database", async (original) => ({
  ...(await original<typeof import("@/lib/server/platform/database")>()),
  openDatabase: async () => {
    steps.push("open database");
  },
  closeDatabase: async () => {
    steps.push("close database");
  },
}));
vi.mock("@/lib/server/jobs/worker", () => ({
  createJobWorker: () => ({
    wake: () => {},
    start: () => steps.push("start worker"),
    stop: async () => {
      steps.push("stop worker");
    },
  }),
}));
vi.mock("@/lib/server/platform/scheduler", () => ({
  createScheduler: () => ({
    start: async () => {
      steps.push("start scheduler");
    },
    stop: async () => {
      steps.push("stop scheduler");
    },
  }),
}));
vi.mock("@/lib/server/entry/log", () => ({ configureLogging: async () => {} }));
vi.mock("@/lib/server/platform/assistant", async (original) => {
  const real = await original<typeof import("@/lib/server/platform/assistant")>();
  return {
    ...real,
    startAssistant: (...args: Parameters<typeof real.startAssistant>) => {
      steps.push("start assistant");
      real.startAssistant(...args);
    },
    stopAssistant: async () => {
      steps.push("stop assistant");
      await real.stopAssistant();
    },
  };
});

const OWNER = "assistant-shutdown";

beforeEach(async () => {
  steps.length = 0;
  await freshUser(OWNER);
});

describe("process", () => {
  it("starts the host after the worker and stops it before the database closes", async () => {
    process.env.DATABASE_URL ??= "pglite://memory";
    const { ensureBackground } = await import("@/lib/server/platform/process");
    const background = await ensureBackground();
    expect(steps).toEqual(["open database", "start worker", "start assistant", "start scheduler"]);
    steps.length = 0;
    await background.stop(Date.now() + SHUTDOWN_DEADLINE_MS);
    expect(steps).toEqual(["stop scheduler", "stop assistant", "stop worker", "close database"]);
  });

  it("stopping interrupts a brain call in flight and leaves its attempt counted", async () => {
    await enableAssistant(OWNER);
    let calls = 0;
    const hanging = Layer.succeed(
      Brain,
      Brain.of({
        run: () =>
          Effect.suspend(() => {
            calls += 1;
            return Effect.never;
          }),
      }),
    );
    startAssistant(makeAssistantHost(hanging), 60_000);
    await vi.waitFor(() => expect(calls).toBe(1));
    await stopAssistant();
    const [cut] = await sql<{ status: string; attempts: number; claimed_at: number | null }>(
      "SELECT status, attempts, claimed_at FROM assistant_events WHERE user_id = ? AND kind <> ?",
      OWNER,
      MESSAGE,
    );
    expect(cut).toMatchObject({ status: "pending", attempts: 1 });
    expect(cut?.claimed_at).not.toBeNull();
    expect(await sql("SELECT * FROM assistant_runs WHERE user_id = ?", OWNER)).toEqual([]);
  });
});
