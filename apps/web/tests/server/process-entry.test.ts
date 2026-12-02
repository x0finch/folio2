import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEAD_JOB_RETENTION_MS } from "@/lib/server/jobs/constants";
import type { Enqueued } from "@/lib/server/jobs/queue";
import { runBackground } from "@/lib/server/runtime";
import { SCHEDULES } from "@/lib/server/schedules/list";
import { refreshStaleRefIndex } from "@/lib/server/sync/ref-index";
import { sql } from "./_kit/database";
import { db } from "./_kit/db";
import { freshUser } from "./_kit/user";

// The entry shells. `fetch` (`src/server.ts`) adds `private, no-store` when the response declares no cache policy and rethrows errors.
// A scheduled run enqueues what its schedule declares (daily: per-user jobs and the ref index; sweep: a full sync round) and
// rejects on an enqueue failure, so its tick stays unrecorded; dead-job pruning is a schedule of its own.
// The framework handler, the process start-up and the job queue are replaced by test doubles.

const inner = vi.hoisted(() => ({
  fetch: async (_req: Request): Promise<Response> => new Response("ok"),
}));
vi.mock("@tanstack/react-start/server-entry", () => ({
  default: { fetch: (req: Request) => inner.fetch(req) },
  createServerEntry: (entry: unknown) => entry,
}));

const background = vi.hoisted(() => ({ started: 0 }));
vi.mock("@/lib/server/platform/process", () => ({
  ensureBackground: async () => {
    background.started += 1;
  },
  start: async () => {},
}));

const ledger = vi.hoisted(() => ({
  sent: [] as unknown[],
  failEnqueue: false,
}));
vi.mock("@/lib/server/platform/job-queue", () => ({
  runnerQueue: {
    send: (batch: readonly unknown[]) =>
      Effect.promise(async () => {
        if (ledger.failEnqueue) throw new Error("ledger unreachable");
        ledger.sent.push(...batch);
      }),
    wake: Effect.void,
  },
}));

const { default: entry } = await import("@/server");

const runSchedule = (name: string): Promise<void> => {
  const schedule = SCHEDULES.find((s) => s.name === name);
  if (!schedule) throw new Error(`no schedule ${name}`);
  return runBackground(schedule.run);
};
const USER = "process-entry-user";

beforeEach(async () => {
  Object.assign(ledger, { sent: [], failEnqueue: false });
  background.started = 0;
  await freshUser(USER);
  await db(USER).accounts.create({
    connectorId: "evm",
    platform: "evm:1",
    label: "Wallet",
    creds: JSON.stringify({ address: "0xabc" }),
  });
});

afterEach(() => {
  inner.fetch = async () => new Response("ok");
  vi.unstubAllEnvs();
});

const settle = async (run: Promise<void>): Promise<PromiseSettledResult<void>> =>
  (await Promise.allSettled([run]))[0] as PromiseSettledResult<void>;

const sent = () => ledger.sent as Enqueued[];
const jobsFor = (userId: string) =>
  sent()
    .filter((m) => (m.job as { userId?: string }).userId === userId)
    .map((m) => m.job.kind);

describe("scheduled runs", () => {
  it("daily: enqueues prune-notes + catalogue per user and one ref-index, no sync", async () => {
    const out = await settle(runSchedule("daily"));

    expect(out.status).toBe("fulfilled");
    expect(jobsFor(USER).sort()).toEqual(["catalogue", "prune-notes"]);
    expect(sent().filter((m) => m.job.kind === "ref-index")).toHaveLength(1);
  });

  it("sweep: one sync-round per portfolio with accounts, committed in the table with its round", async () => {
    await sql("DELETE FROM jobs");
    const out = await settle(runSchedule("sweep"));

    expect(out.status).toBe("fulfilled");
    const stored = await sql<{ body: string }>("SELECT body FROM jobs ORDER BY id");
    expect(stored.map((r) => JSON.parse(r.body))).toEqual([
      expect.objectContaining({ kind: "sync-round", userId: USER }),
    ]);
    // Follow-ups come with the round's finish, so nothing for this user went through the queue.
    expect(jobsFor(USER)).toEqual([]);
  });

  it("enqueue failure -> the run rejects, so the tick stays unrecorded", async () => {
    ledger.failEnqueue = true;
    expect((await settle(runSchedule("daily"))).status).toBe("rejected");
  });

  it("prune-dead-jobs: deletes jobs buried longer than the retention, keeps recent dead and live ones", async () => {
    const now = Date.now();
    await sql("DELETE FROM jobs");
    await sql(
      "INSERT INTO jobs (body, run_at, dead_at) VALUES (?, ?, ?), (?, ?, ?), (?, ?, NULL)",
      "old",
      0,
      now - DEAD_JOB_RETENTION_MS - 60_000,
      "recent",
      0,
      now - 60_000,
      "live",
      now,
    );

    expect((await settle(runSchedule("prune-dead-jobs"))).status).toBe("fulfilled");
    const left = await sql<{ body: string }>("SELECT body FROM jobs ORDER BY id");
    expect(left.map((r) => r.body)).toEqual(["recent", "live"]);
  });
});

describe("fetch", () => {
  const call = (req: Request) =>
    (entry as unknown as { fetch: (r: Request) => Promise<Response> }).fetch(req);

  it("response without a cache policy -> adds private, no-store and Vary: cookie, body and status untouched", async () => {
    inner.fetch = async () => new Response("page", { status: 201 });
    const res = await call(new Request("http://localhost/x"));

    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toContain("cookie");
    expect(await res.text()).toBe("page");
  });

  it("declares its own cache policy -> passed through as is", async () => {
    inner.fetch = async () =>
      new Response("logo", { headers: { "cache-control": "public, max-age=60" } });
    const res = await call(new Request("http://localhost/logo"));
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
  });

  it("inner throws -> rethrown as is, never swallowed into a 200", async () => {
    inner.fetch = async () => {
      throw new Error("ssr blew up");
    };
    await expect(call(new Request("http://localhost/boom?secret=1"))).rejects.toThrow(
      "ssr blew up",
    );
  });

  it("a request makes sure the database, worker and schedules are up; the build's prerender does not", async () => {
    await call(new Request("http://localhost/x"));
    expect(background.started).toBe(1);

    vi.stubEnv("TSS_PRERENDERING", "true");
    await call(new Request("http://localhost/"));
    expect(background.started).toBe(1);
  });
});

describe("start-up ref index check", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 11, 1);
  const refIndexJobs = () => sent().filter((m) => m.job.kind === "ref-index");
  const refreshedDaysAgo = (days: number) =>
    sql(
      "INSERT INTO global_token_ref_index (chain_ref, upstream, upstream_local_name, updated_at) VALUES (?, ?, ?, ?)",
      "evm:1/contract:0x0000000000000000000000000000000000000001",
      "coingecko",
      "issued:x",
      NOW - days * DAY_MS,
    );

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await sql("DELETE FROM global_token_ref_index");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never refreshed: enqueues one ref-index", async () => {
    await refreshStaleRefIndex();
    expect(refIndexJobs()).toHaveLength(1);
  });

  it("refreshed 6 days ago: enqueues nothing", async () => {
    await refreshedDaysAgo(6);
    await refreshStaleRefIndex();
    expect(refIndexJobs()).toHaveLength(0);
  });

  it("refreshed 8 days ago: enqueues one ref-index", async () => {
    await refreshedDaysAgo(8);
    await refreshStaleRefIndex();
    expect(refIndexJobs()).toHaveLength(1);
  });

  it("an unreachable queue is logged, never thrown into start-up", async () => {
    ledger.failEnqueue = true;
    await expect(refreshStaleRefIndex()).resolves.toBeUndefined();
  });
});
