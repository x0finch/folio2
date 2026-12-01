import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshStaleRefIndex, runCron } from "@/lib/server/entry/cron";
import type { Enqueued } from "@/lib/server/jobs/queue";
import { sql } from "./_kit/database";
import { db } from "./_kit/db";
import { freshUser } from "./_kit/user";

// The two entry shells. `fetch` (`src/server.ts`) adds `private, no-store` when the response declares no cache policy and rethrows errors.
// A scheduled run (`runCron`) enqueues by kind (daily: per-user jobs and the ref index; sweep: a full sync round), pokes the queue after
// enqueueing, rejects on an enqueue failure but still pokes, and a poke failure never masks a successful enqueue.
// The framework handler, the process start-up and the job ledger are replaced by test doubles.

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
  pokes: 0,
  sentAtPoke: -1,
  failEnqueue: false,
  failPoke: false,
}));
vi.mock("@/lib/server/platform/job-queue", () => ({
  runnerQueue: {
    send: (batch: readonly unknown[]) =>
      Effect.promise(async () => {
        if (ledger.failEnqueue) throw new Error("ledger unreachable");
        ledger.sent.push(...batch);
      }),
    poke: Effect.promise(async () => {
      // Record how many were enqueued at poke time: the poke is a final check after enqueueing.
      ledger.pokes += 1;
      ledger.sentAtPoke = ledger.sent.length;
      if (ledger.failPoke) throw new Error("poke refused");
    }),
  },
}));

const { default: entry } = await import("@/server");

const DAILY = "0 23 * * *";
const HOURLY = "30 * * * *";
const USER = "process-entry-user";

beforeEach(async () => {
  Object.assign(ledger, {
    sent: [],
    pokes: 0,
    sentAtPoke: -1,
    failEnqueue: false,
    failPoke: false,
  });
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
  it("daily: enqueues prune-notes + catalogue per user and one ref-index, no sync; pokes the queue after", async () => {
    const out = await settle(runCron("daily", DAILY));

    expect(out.status).toBe("fulfilled");
    expect(jobsFor(USER).sort()).toEqual(["catalogue", "prune-notes"]);
    expect(sent().filter((m) => m.job.kind === "ref-index")).toHaveLength(1);
    expect(ledger.pokes).toBe(1);
    expect(ledger.sentAtPoke).toBe(sent().length);
  });

  it("sweep: one sync-account per account plus per-user price / reference jobs; pokes again", async () => {
    const out = await settle(runCron("sweep", HOURLY));

    expect(out.status).toBe("fulfilled");
    const kinds = jobsFor(USER);
    expect(kinds.filter((k) => k === "sync-account")).toHaveLength(1);
    expect(kinds).toContain("prices");
    expect(kinds).not.toContain("prune-notes");
    expect(ledger.pokes).toBe(1);
  });

  it("enqueue failure -> the run rejects (so the tick stays unrecorded) but the queue is still poked", async () => {
    ledger.failEnqueue = true;
    const out = await settle(runCron("daily", DAILY));

    expect(out.status).toBe("rejected");
    expect(ledger.pokes).toBe(1);
  });

  it("poke failure -> does not mask a successful enqueue, the run still counts as success", async () => {
    ledger.failPoke = true;
    const out = await settle(runCron("daily", DAILY));

    expect(out.status).toBe("fulfilled");
    expect(jobsFor(USER).sort()).toEqual(["catalogue", "prune-notes"]);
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
