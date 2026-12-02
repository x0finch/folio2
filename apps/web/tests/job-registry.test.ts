import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { decodeJob, JOBS, resolveJob } from "@/lib/server/jobs/registry";

describe("the job registry", () => {
  it("every kind is listed once: a second definition with the same kind would shadow the first", () => {
    const kinds = JOBS.map((job) => job.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it("every definition allows at least one attempt and some time to run", () => {
    for (const job of JOBS) {
      expect(job.maxAttempts, job.kind).toBeGreaterThanOrEqual(1);
      expect(job.timeoutMs, job.kind).toBeGreaterThan(0);
    }
  });
});

describe("decodeJob", () => {
  const sync = {
    kind: "sync-account",
    userId: "u1",
    portfolioId: "pf1",
    roundId: "r1",
    accountId: "a1",
  };

  it("sync-account decodes as is", () => {
    expect(decodeJob(sync)).toEqual(Result.succeed(sync));
  });

  it.each([
    "fx",
    "platforms",
    "catalogue",
    "defi-logos",
    "prune-notes",
    "prices",
    "daily-prices",
  ])("%s decodes as is", (kind) => {
    expect(decodeJob({ kind, userId: "u1" })).toEqual(Result.succeed({ kind, userId: "u1" }));
  });

  it("ref-index carries nothing but its kind", () => {
    expect(decodeJob({ kind: "ref-index" })).toEqual(Result.succeed({ kind: "ref-index" }));
  });

  it("retired warm-user: Left", () => {
    expect(Result.isFailure(decodeJob({ kind: "warm-user", userId: "u1" }))).toBe(true);
  });

  it("extra fields are dropped: leftovers from older versions never leak into the handler", () => {
    expect(decodeJob({ ...sync, extra: 1 })).toEqual(Result.succeed(sync));
  });

  it.each([
    ["missing field", { kind: "prices" }],
    ["missing fields", { kind: "sync-account", userId: "u1" }],
    ["empty id", { ...sync, accountId: "" }],
    ["wrong type", { ...sync, roundId: 42 }],
    ["no kind", { userId: "u1" }],
    ["not an object", "sync-account"],
    ["null", null],
  ])("%s → Left", (_name, body) => {
    expect(Result.isFailure(decodeJob(body))).toBe(true);
  });

  it("error message does not echo the value", () => {
    const secretish = "user-id-that-must-not-be-logged";
    const out = decodeJob({ ...sync, userId: secretish, accountId: 7 });
    expect(Result.isFailure(out)).toBe(true);
    if (Result.isFailure(out)) expect(out.failure).not.toContain(secretish);
  });

  it("the error names the path and the issue kind", () => {
    expect(decodeJob({ ...sync, roundId: 42 })).toEqual(Result.fail("roundId: InvalidType"));
  });
});

describe("resolveJob (a stored body)", () => {
  it("binds the body to its definition's limits", () => {
    const resolved = resolveJob(JSON.stringify({ kind: "ref-index" }));
    const definition = JOBS.find((job) => job.kind === "ref-index");
    expect(Result.isSuccess(resolved) && resolved.success).toMatchObject({
      kind: "ref-index",
      maxAttempts: definition?.maxAttempts,
      timeoutMs: definition?.timeoutMs,
    });
  });

  it("not JSON, or an unknown kind: Left, without the body's text", () => {
    expect(resolveJob("{not json")).toEqual(Result.fail("<root>: not JSON"));
    expect(resolveJob(JSON.stringify({ kind: "user-id-like-thing" }))).toEqual(
      Result.fail("kind: unknown job kind"),
    );
  });
});
