import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { AssistantDoc, AssistantEvent, AssistantMessage, AssistantRun } from "../src";
import { user } from "../src/schema/auth";
import { db, forDomain, forGlobal, rows } from "./harness";

// The assistant's store keeps the kernel's semantics (insert-or-skip, upserts that keep the first
// write's place, every document version), stays per user, and is cut whole when a change is refused.

const assistant = forDomain((db) => db.assistant);
const global = forGlobal((db) => db.assistant);

const USER = "assistant-user";
const OTHER = "assistant-other";

const resetUser = async (userId: string) => {
  await db.delete(user).where(eq(user.id, userId));
  await db.insert(user).values({
    id: userId,
    name: userId,
    email: `${userId}@example.com`,
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
};

beforeEach(async () => {
  await resetUser(USER);
  await resetUser(OTHER);
});

const event = (id: string, extra: Partial<AssistantEvent> = {}): AssistantEvent => ({
  id,
  owner: USER,
  kind: "message",
  thread: "main",
  provenance: "owner",
  dueAt: 10,
  createdAt: 10,
  status: "pending",
  attempts: 0,
  ...extra,
});

const message = (id: string, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
  id,
  owner: USER,
  thread: "main",
  to: "conversation",
  text: `text of ${id}`,
  provenance: "self",
  runId: "run-1",
  reply: true,
  status: "pending",
  attempts: 0,
  dueAt: 10,
  createdAt: 10,
  ...extra,
});

const doc = (key: string, version: number, body = `v${version}`): AssistantDoc => ({
  owner: USER,
  namespace: "notes",
  key,
  body,
  version,
  provenance: "self",
  updatedAt: version,
});

const run = (id: string): AssistantRun => ({
  id,
  owner: USER,
  kind: "message",
  thread: "main",
  provenance: "owner",
  eventIds: ["e1"],
  startedAt: 1,
  endedAt: 2,
  status: "ok",
  usage: { inputTokens: 300, outputTokens: 20 },
  toolCalls: [{ name: "get_overview", ok: true }],
  messageIds: ["m1"],
  summary: `summary of ${id}`,
  model: "anthropic:claude",
});

describe("commit", () => {
  it("skips an event whose id exists and returns its id; the stored row is the first one", async () => {
    expect(await assistant(USER).commit([{ _tag: "EventInsert", event: event("e1") }])).toEqual([]);
    const again = await assistant(USER).commit([
      { _tag: "EventInsert", event: event("e1", { text: "second" }) },
      { _tag: "EventInsert", event: event("e2") },
    ]);
    expect(again).toEqual(["e1"]);
    const stored = await assistant(USER).events();
    expect(stored.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(stored[0]?.text).toBeUndefined();
  });

  it("round-trips every event field, payload as JSON, and absent optionals as absent", async () => {
    const full = event("e1", {
      claimedAt: 11,
      text: "hello",
      source: "conversation",
      payload: { id: "x", nested: [1, "two"] },
      reason: "why",
      model: "openai:gpt-5",
    });
    await assistant(USER).commit([
      { _tag: "EventInsert", event: full },
      { _tag: "EventInsert", event: event("e2") },
    ]);
    const [first, second] = await assistant(USER).events();
    expect(first).toEqual(full);
    expect(second).toEqual(event("e2"));
    expect(second?.payload).toBeUndefined();
  });

  it("an update keeps the event where it was first written", async () => {
    await assistant(USER).commit([
      { _tag: "EventInsert", event: event("e1") },
      { _tag: "EventInsert", event: event("e2") },
    ]);
    await assistant(USER).commit([
      { _tag: "EventUpdate", event: event("e1", { status: "done", attempts: 1 }) },
    ]);
    const stored = await assistant(USER).events();
    expect(stored.map((e) => [e.id, e.status])).toEqual([
      ["e1", "done"],
      ["e2", "pending"],
    ]);
  });

  it("is all or nothing: a change naming another owner writes none of the batch", async () => {
    await expect(
      assistant(USER).commit([
        { _tag: "EventInsert", event: event("e1") },
        { _tag: "EventInsert", event: event("e2", { owner: OTHER }) },
      ]),
    ).rejects.toThrow();
    expect(await assistant(USER).events()).toEqual([]);
    expect(await assistant(OTHER).events()).toEqual([]);
  });

  it("is all or nothing: a statement failing halfway rolls back the earlier ones", async () => {
    await expect(
      assistant(USER).commit([
        { _tag: "EventInsert", event: event("e1") },
        { _tag: "MessagePut", message: message("m1", { text: "nul \u0000 byte" }) },
      ]),
    ).rejects.toThrow();
    expect(await assistant(USER).events()).toEqual([]);
  });

  it("puts messages, replacing by id and keeping their order", async () => {
    await assistant(USER).commit([
      { _tag: "MessagePut", message: message("m1") },
      { _tag: "MessagePut", message: message("m2", { system: true, urgent: false }) },
    ]);
    await assistant(USER).commit([
      { _tag: "MessagePut", message: message("m1", { status: "sent", sentAt: 12, attempts: 1 }) },
    ]);
    expect(await assistant(USER).messages()).toEqual([
      message("m1", { status: "sent", sentAt: 12, attempts: 1 }),
      message("m2", { system: true, urgent: false }),
    ]);
  });

  it("keeps every document version, deleted ones included; a re-created document goes last", async () => {
    await assistant(USER).commit([
      { _tag: "DocPut", doc: doc("a", 1) },
      { _tag: "DocPut", doc: doc("b", 1) },
      { _tag: "DocPut", doc: doc("a", 2) },
    ]);
    expect(await assistant(USER).doc("notes", "a")).toEqual(doc("a", 2));
    expect((await assistant(USER).docs()).map((d) => d.key)).toEqual(["a", "b"]);
    await assistant(USER).commit([
      { _tag: "DocDelete", owner: USER, namespace: "notes", key: "a" },
    ]);
    expect(await assistant(USER).doc("notes", "a")).toBeUndefined();
    expect(await assistant(USER).docHistory("notes", "a")).toEqual([doc("a", 1), doc("a", 2)]);
    await assistant(USER).commit([{ _tag: "DocPut", doc: doc("a", 3) }]);
    expect((await assistant(USER).docs("notes")).map((d) => d.key)).toEqual(["b", "a"]);
    expect(await assistant(USER).docs("other")).toEqual([]);
  });

  it("appends runs, newest first, a repeated run id included", async () => {
    await assistant(USER).commit([{ _tag: "RunPut", run: run("r1") }]);
    await assistant(USER).commit([{ _tag: "RunPut", run: run("r2") }]);
    await assistant(USER).commit([{ _tag: "RunPut", run: run("r1") }]);
    expect((await assistant(USER).runs(10)).map((r) => r.id)).toEqual(["r1", "r2", "r1"]);
    expect(await assistant(USER).runs(1)).toEqual([run("r1")]);
  });
});

describe("queries", () => {
  it("filter by status, kind, thread and due time", async () => {
    await assistant(USER).commit([
      { _tag: "EventInsert", event: event("due", { dueAt: 5 }) },
      { _tag: "EventInsert", event: event("later", { dueAt: 50 }) },
      { _tag: "EventInsert", event: event("wake", { kind: "wake", dueAt: 5 }) },
      { _tag: "EventInsert", event: event("side", { thread: "side", dueAt: 5 }) },
      { _tag: "EventInsert", event: event("done", { status: "done", dueAt: 5 }) },
    ]);
    const ids = async (query: Parameters<ReturnType<typeof assistant>["events"]>[0]) =>
      (await assistant(USER).events(query)).map((e) => e.id);
    expect(await ids({ status: "pending", dueBefore: 10 })).toEqual(["due", "wake", "side"]);
    expect(await ids({ kind: "wake" })).toEqual(["wake"]);
    expect(await ids({ thread: "side" })).toEqual(["side"]);
    expect(await ids({ status: "done" })).toEqual(["done"]);
  });

  it("filter messages by status, thread and due time", async () => {
    await assistant(USER).commit([
      { _tag: "MessagePut", message: message("now", { dueAt: 5 }) },
      { _tag: "MessagePut", message: message("later", { dueAt: 50 }) },
      { _tag: "MessagePut", message: message("side", { thread: "side", dueAt: 5 }) },
      { _tag: "MessagePut", message: message("sent", { status: "sent", dueAt: 5 }) },
    ]);
    const ids = async (query: Parameters<ReturnType<typeof assistant>["messages"]>[0]) =>
      (await assistant(USER).messages(query)).map((m) => m.id);
    expect(await ids({ status: "pending", dueBefore: 10 })).toEqual(["now", "side"]);
    expect(await ids({ thread: "side" })).toEqual(["side"]);
  });

  it("are per user: another user's rows are invisible", async () => {
    await assistant(USER).commit([
      { _tag: "EventInsert", event: event("e1") },
      { _tag: "MessagePut", message: message("m1") },
      { _tag: "DocPut", doc: doc("a", 1) },
      { _tag: "RunPut", run: run("r1") },
    ]);
    expect(await assistant(OTHER).events()).toEqual([]);
    expect(await assistant(OTHER).messages()).toEqual([]);
    expect(await assistant(OTHER).docs()).toEqual([]);
    expect(await assistant(OTHER).docHistory("notes", "a")).toEqual([]);
    expect(await assistant(OTHER).runs(10)).toEqual([]);
    expect(await assistant(OTHER).doc("notes", "a")).toBeUndefined();
  });

  it("the same event id under two users is two events", async () => {
    await assistant(USER).commit([{ _tag: "EventInsert", event: event("first-run") }]);
    const other = await assistant(OTHER).commit([
      { _tag: "EventInsert", event: event("first-run", { owner: OTHER }) },
    ]);
    expect(other).toEqual([]);
    expect(await assistant(OTHER).events()).toHaveLength(1);
  });
});

describe("deleteAll", () => {
  it("forgets this user's store and leaves settings, keys and other users alone", async () => {
    await assistant(USER).updateSettings({ defaultModel: "anthropic:claude" });
    await assistant(USER).putKey(key("anthropic"));
    for (const owner of [USER, OTHER])
      await assistant(owner).commit([
        { _tag: "EventInsert", event: event("e1", { owner }) },
        { _tag: "MessagePut", message: message("m1", { owner }) },
        { _tag: "DocPut", doc: { ...doc("a", 1), owner } },
        { _tag: "RunPut", run: { ...run("r1"), owner } },
      ]);
    await assistant(USER).deleteAll();
    expect(await assistant(USER).events()).toEqual([]);
    expect(await assistant(USER).messages()).toEqual([]);
    expect(await assistant(USER).runs(10)).toEqual([]);
    expect(await assistant(USER).docHistory("notes", "a")).toEqual([]);
    expect(await assistant(OTHER).events()).toHaveLength(1);
    expect((await assistant(USER).settings()).defaultModel).toBe("anthropic:claude");
    expect(await assistant(USER).keys()).toHaveLength(1);
  });
});

const key = (
  provider: string,
  extra: Partial<Parameters<ReturnType<typeof assistant>["putKey"]>[0]> = {},
) => ({
  provider,
  sealedKey: `sealed-${provider}`,
  last4: "abcd",
  checkedAt: 5,
  checkOk: true,
  checkDetail: null,
  ...extra,
});

describe("settings and keys", () => {
  it("settings read empty without a row and update only the given fields", async () => {
    expect(await assistant(USER).settings()).toEqual({
      defaultModel: null,
      timeZone: null,
      currency: null,
    });
    await assistant(USER).updateSettings({ timeZone: "Europe/Berlin" });
    await assistant(USER).updateSettings({ defaultModel: "openai:gpt-5" });
    expect(await assistant(USER).settings()).toEqual({
      defaultModel: "openai:gpt-5",
      timeZone: "Europe/Berlin",
      currency: null,
    });
    await assistant(USER).updateSettings({ defaultModel: null });
    expect((await assistant(USER).settings()).defaultModel).toBeNull();
    expect((await assistant(OTHER).settings()).timeZone).toBeNull();
  });

  it("one key per provider, replaced on save, removed by provider", async () => {
    await assistant(USER).putKey(key("openai"));
    await assistant(USER).putKey(key("anthropic"));
    await assistant(USER).putKey(
      key("openai", { last4: "wxyz", checkOk: false, checkDetail: "authentication failed" }),
    );
    const keys = await assistant(USER).keys();
    expect(keys.map((k) => [k.provider, k.last4, k.checkOk, k.checkDetail])).toEqual([
      ["anthropic", "abcd", true, null],
      ["openai", "wxyz", false, "authentication failed"],
    ]);
    expect(keys[0]?.updatedAt).toEqual(expect.any(Number));
    await assistant(USER).removeKey("openai");
    expect((await assistant(USER).keys()).map((k) => k.provider)).toEqual(["anthropic"]);
    expect(await assistant(OTHER).keys()).toEqual([]);
  });

  it("owners are the users with a default model and at least one key", async () => {
    await assistant(USER).updateSettings({ defaultModel: "anthropic:claude" });
    await assistant(OTHER).putKey(key("anthropic"));
    expect(await global().owners()).toEqual([]);
    await assistant(USER).putKey(key("openai"));
    expect(await global().owners()).toEqual([USER]);
    await assistant(OTHER).updateSettings({ timeZone: "UTC" });
    expect(await global().owners()).toEqual([USER]);
    await assistant(OTHER).updateSettings({ defaultModel: "anthropic:claude" });
    expect(await global().owners()).toEqual([USER, OTHER].sort());
    await assistant(USER).removeKey("openai");
    expect(await global().owners()).toEqual([OTHER]);
  });

  it("a deleted user takes every assistant row with them", async () => {
    await assistant(USER).putKey(key("openai"));
    await assistant(USER).updateSettings({ defaultModel: "openai:gpt-5" });
    await assistant(USER).commit([{ _tag: "DocPut", doc: doc("a", 1) }]);
    await db.delete(user).where(eq(user.id, USER));
    const left = await rows<{ n: number }>(
      sql`select (select count(*) from model_keys) + (select count(*) from assistant_settings) + (select count(*) from assistant_doc_versions) as n`,
    );
    expect(Number(left[0]?.n)).toBe(0);
  });
});
