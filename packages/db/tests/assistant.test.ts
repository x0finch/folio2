import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type {
  AssistantDoc,
  AssistantEvent,
  AssistantMemory,
  AssistantMessage,
  AssistantRun,
} from "../src";
import { user } from "../src/schema/auth";
import { db, forDomain, forGlobal, NOW, resetUser, rows } from "./harness";

// The assistant's store keeps the kernel's semantics (insert-or-skip, upserts that keep the first
// write's place, every document version), stays per user, and is cut whole when a change is refused.

const assistant = forDomain((db) => db.assistant);
const global = forGlobal((db) => db.assistant);

const USER = "assistant-user";
const OTHER = "assistant-other";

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

  it("the owner's own document text is the next version, as theirs; empty text deletes it", async () => {
    await assistant(USER).commit([{ _tag: "DocPut", doc: doc("a", 1) }]);
    await assistant(USER).putOwnDoc("notes", "a", "mine");
    expect(await assistant(USER).doc("notes", "a")).toEqual({
      ...doc("a", 2, "mine"),
      provenance: "owner",
      updatedAt: NOW,
    });
    await assistant(USER).putOwnDoc("notes", "a", "");
    expect(await assistant(USER).doc("notes", "a")).toBeUndefined();
    await assistant(USER).putOwnDoc("notes", "a", "again");
    expect((await assistant(USER).doc("notes", "a"))?.version).toBe(3);
  });

  it("appends runs, newest first, a repeated run id included", async () => {
    for (const id of ["r1", "r2", "r1", "r3"])
      await assistant(USER).commit([{ _tag: "RunPut", run: run(id) }]);
    expect((await assistant(USER).runs(10)).map((r) => r.id)).toEqual(["r3", "r1", "r2", "r1"]);
    expect(await assistant(USER).runs(1)).toEqual([run("r3")]);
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

const DAY = 24 * 60 * 60 * 1000;

const memory = (
  id: string,
  text: string,
  extra: Partial<AssistantMemory> = {},
): AssistantMemory => ({
  id,
  owner: USER,
  text,
  source: "bot",
  importance: 3,
  provenance: "self",
  createdAt: 10,
  updatedAt: 10,
  ...extra,
});

const putMemories = (owner: string, memories: ReadonlyArray<AssistantMemory>) =>
  assistant(owner).commit(memories.map((m) => ({ _tag: "MemoryPut" as const, memory: m })));

describe("memories", () => {
  it("round-trip every field, replace by id, and are most important first without a search", async () => {
    const full = memory("a", "Owner reports in euros", {
      source: "owner",
      importance: 5,
      expiresAt: 99,
      provenance: "owner",
      lastUsedAt: 20,
    });
    await putMemories(USER, [memory("b", "Prefers short answers"), full]);
    await putMemories(USER, [memory("b", "Prefers short answers, in Chinese", { updatedAt: 30 })]);
    expect(await assistant(USER).memories()).toEqual([
      full,
      memory("b", "Prefers short answers, in Chinese", { updatedAt: 30 }),
    ]);
    await assistant(USER).commit([{ _tag: "MemoryDelete", owner: USER, id: "a" }]);
    expect((await assistant(USER).memories()).map((m) => m.id)).toEqual(["b"]);
  });

  it("touch marks them used and nothing else", async () => {
    await putMemories(USER, [memory("a", "one"), memory("b", "two")]);
    await assistant(USER).commit([{ _tag: "MemoryTouch", owner: USER, ids: ["a"], at: 50 }]);
    expect(await assistant(USER).memories()).toEqual([
      memory("a", "one", { lastUsedAt: 50 }),
      memory("b", "two"),
    ]);
  });

  it("filter by expiry, source, durability and importance", async () => {
    await putMemories(USER, [
      memory("gone", "expired", { expiresAt: 100 }),
      memory("soon", "temporary", { expiresAt: 500, source: "owner" }),
      memory("kept", "permanent", { importance: 5, source: "manual" }),
    ]);
    const ids = async (query: Parameters<ReturnType<typeof assistant>["memories"]>[0]) =>
      (await assistant(USER).memories(query)).map((m) => m.id);
    expect(await ids({})).toEqual(["kept", "gone", "soon"]);
    expect(await ids({ now: 100 })).toEqual(["kept", "soon"]);
    expect(await ids({ durability: "temporary", now: 100 })).toEqual(["soon"]);
    expect(await ids({ durability: "permanent" })).toEqual(["kept"]);
    expect(await ids({ source: "owner" })).toEqual(["soon"]);
    expect(await ids({ minImportance: 4 })).toEqual(["kept"]);
    expect(await ids({ limit: 1 })).toEqual(["kept"]);
  });

  it("a search finds any of its words, stemmed, and ranks by how many match", async () => {
    await putMemories(USER, [
      memory("one", "Never trades perpetual futures"),
      memory("both", "Holds ETH long term and never sells perpetual positions"),
      memory("none", "Lives in Lisbon"),
    ]);
    const ids = async (about: string) =>
      (await assistant(USER).memories({ about })).map((m) => m.id);
    expect(await ids("perpetuals selling")).toEqual(["both", "one"]);
    expect(await ids("Lisbon")).toEqual(["none"]);
    expect(await ids("the of")).toEqual([]);
  });

  it("a search finds Chinese words inside a sentence written without spaces", async () => {
    await putMemories(USER, [memory("perp", "主人从不碰永续合约"), memory("city", "主人住在上海")]);
    const ids = async (about: string) =>
      (await assistant(USER).memories({ about })).map((m) => m.id);
    expect(await ids("永续合约的风险")).toEqual(["perp"]);
    expect(await ids("上海")).toEqual(["city"]);
  });

  it("among equal matches, the more important and the more recently used rank first", async () => {
    await putMemories(USER, [
      memory("low", "Tracks the bitcoin price", { importance: 2 }),
      memory("high", "Tracks the bitcoin price daily", { importance: 5 }),
      memory("stale", "Bitcoin is held in cold storage", { updatedAt: 0 }),
      memory("used", "Bitcoin is held on an exchange", { updatedAt: 0, lastUsedAt: 60 * DAY }),
    ]);
    const ids = async (about: string) =>
      (await assistant(USER).memories({ about, now: 60 * DAY })).map((m) => m.id);
    const ranked = await ids("bitcoin");
    expect(ranked.indexOf("high")).toBeLessThan(ranked.indexOf("low"));
    expect(ranked.indexOf("used")).toBeLessThan(ranked.indexOf("stale"));
  });

  it("the owner's own edits are theirs; deleting takes one or all", async () => {
    await putMemories(USER, [memory("a", "one"), memory("b", "two"), memory("c", "three")]);
    const {
      owner: _,
      provenance: __,
      ...edited
    } = memory("a", "one, corrected", {
      source: "bot",
      importance: 5,
      updatedAt: 40,
    });
    await assistant(USER).putOwnMemory(edited);
    expect((await assistant(USER).memories())[0]).toEqual({
      ...edited,
      owner: USER,
      provenance: "owner",
    });
    await assistant(USER).deleteMemories("b");
    expect((await assistant(USER).memories()).map((m) => m.id)).toEqual(["a", "c"]);
    await putMemories(OTHER, [memory("x", "theirs", { owner: OTHER })]);
    await assistant(USER).deleteMemories();
    expect(await assistant(USER).memories()).toEqual([]);
    expect(await assistant(OTHER).memories()).toHaveLength(1);
  });

  it("are per user", async () => {
    await putMemories(USER, [memory("a", "Owner reports in euros")]);
    expect(await assistant(OTHER).memories()).toEqual([]);
    expect(await assistant(OTHER).memories({ about: "euros" })).toEqual([]);
    await assistant(OTHER).commit([{ _tag: "MemoryDelete", owner: OTHER, id: "a" }]);
    await assistant(OTHER).commit([{ _tag: "MemoryTouch", owner: OTHER, ids: ["a"], at: 9 }]);
    expect(await assistant(USER).memories()).toEqual([memory("a", "Owner reports in euros")]);
  });
});

describe("notes from an earlier version", () => {
  // The statements of the migration that move notes, run again on notes seeded the old way.
  const noteMoves = readFileSync(
    fileURLToPath(new URL("../drizzle/0004_assistant_memories.sql", import.meta.url)),
    "utf8",
  )
    .split("--> statement-breakpoint")
    .filter((statement) => statement.includes("'notes'"));

  const note = (key: string, body: string, provenance: AssistantDoc["provenance"] = "self") => ({
    _tag: "DocPut" as const,
    doc: { ...doc(key, 1, body), provenance, updatedAt: 7 },
  });

  it("become memories, pinned ones important; the profile note becomes the profile", async () => {
    await assistant(USER).commit([
      note("prefs", JSON.stringify({ text: "Reports in EUR", description: "", pinned: true })),
      note(
        "habits",
        JSON.stringify({ text: "Checks in on Mondays", description: "", pinned: false }),
      ),
      note("broken", "not json"),
      note("empty", JSON.stringify({ text: "  ", description: "", pinned: false })),
      note(
        "owner-profile",
        JSON.stringify({ text: "A careful saver", description: "", pinned: true }),
      ),
      { _tag: "DocPut", doc: { ...doc("snapshot", 1, "{}"), namespace: "dreaming" } },
      { _tag: "DocPut", doc: { ...doc("cursor", 1, "{}"), namespace: "dreaming" } },
    ]);
    for (const statement of noteMoves) await db.execute(sql.raw(statement));

    const moved = await assistant(USER).memories();
    expect(moved.map((m) => [m.text, m.importance, m.source, m.provenance, m.createdAt])).toEqual([
      ["Reports in EUR", 4, "bot", "self", 7],
      ["Checks in on Mondays", 3, "bot", "self", 7],
    ]);
    expect((await assistant(USER).doc("profile", "owner"))?.body).toBe("A careful saver");
    expect(await assistant(USER).docs("notes")).toEqual([]);
    expect((await assistant(USER).docs("dreaming")).map((d) => d.key)).toEqual(["cursor"]);
    expect(await assistant(USER).memories({ about: "Monday" })).toHaveLength(1);
  });
});

const series = (name: string, owner = USER) => ({
  owner,
  name,
  unit: "points",
  description: `the ${name} index`,
  source: "the index page",
  provenance: "self" as const,
  createdAt: 1,
  updatedAt: 2,
});

const pointsPut = (name: string, points: Array<[number, number, string?]>, keep = 1000) => ({
  _tag: "PointsPut" as const,
  owner: USER,
  series: name,
  keep,
  points: points.map(([at, value, source]) => ({
    at,
    value,
    ...(source === undefined ? {} : { source }),
  })),
});

const NOTE = { namespace: "owner", key: "removed", keep: 10 };

describe("series", () => {
  it("keep points oldest first, replace a point at the same time, and trim to the newest", async () => {
    await assistant(USER).commit([
      { _tag: "SeriesPut", series: series("fg") },
      pointsPut("fg", [
        [10, 40.5, "page"],
        [20, 41],
        [20, 44, "page, again"],
        [30, 52],
      ]),
    ]);
    expect(await assistant(USER).points("fg")).toEqual([
      { at: 10, value: 40.5, source: "page" },
      { at: 20, value: 44, source: "page, again" },
      { at: 30, value: 52 },
    ]);
    expect(await assistant(USER).points("fg", { from: 15, to: 30 })).toHaveLength(2);
    expect((await assistant(USER).points("fg", { last: 1 })).map((p) => p.at)).toEqual([30]);

    await assistant(USER).commit([pointsPut("fg", [[40, 60]], 2)]);
    expect((await assistant(USER).points("fg")).map((p) => p.at)).toEqual([30, 40]);
    expect(await assistant(USER).series()).toEqual([
      {
        ...series("fg"),
        points: 2,
        first: { at: 30, value: 52 },
        last: { at: 40, value: 60 },
      },
    ]);
  });

  it("refuse points for a series that does not exist, writing nothing of the batch", async () => {
    await expect(
      assistant(USER).commit([
        { _tag: "SeriesPut", series: series("fg") },
        pointsPut("missing", [[10, 1]]),
      ]),
    ).rejects.toThrow();
    expect(await assistant(USER).series()).toEqual([]);
  });

  it("are per user, and deleting one takes its points and is noted for the next run", async () => {
    await assistant(USER).commit([
      { _tag: "SeriesPut", series: series("fg") },
      pointsPut("fg", [[10, 1]]),
    ]);
    await assistant(OTHER).commit([{ _tag: "SeriesPut", series: series("fg", OTHER) }]);
    expect(await assistant(OTHER).points("fg")).toEqual([]);

    expect(await assistant(USER).deleteOwnSeries("fg", NOTE)).toBe(true);
    expect(await assistant(USER).deleteOwnSeries("fg", NOTE)).toBe(false);
    expect(await assistant(USER).series()).toEqual([]);
    expect(await rows(sql`select * from assistant_series_points`)).toEqual([]);
    expect((await assistant(USER).doc("owner", "removed"))?.body).toContain('"series":"fg"');
    expect(await assistant(OTHER).series()).toHaveLength(1);
  });
});

const file = (path: string, content: string, owner = USER) => ({
  _tag: "FilePut" as const,
  file: { owner, path, content, size: content.length, provenance: "self" as const, updatedAt: 7 },
});

describe("files", () => {
  it("list without content by path, read whole, replace by path, and delete", async () => {
    await assistant(USER).commit([file("b.md", "first"), file("a/raw.html", "<p>x</p>")]);
    await assistant(USER).commit([file("b.md", "second")]);
    expect(await assistant(USER).files()).toEqual([
      { owner: USER, path: "a/raw.html", size: 8, provenance: "self" as const, updatedAt: 7 },
      { owner: USER, path: "b.md", size: 6, provenance: "self" as const, updatedAt: 7 },
    ]);
    expect((await assistant(USER).file("b.md"))?.content).toBe("second");
    expect(await assistant(USER).file("c.md")).toBeUndefined();
    await assistant(USER).commit([{ _tag: "FileDelete", owner: USER, path: "b.md" }]);
    expect((await assistant(USER).files()).map((f) => f.path)).toEqual(["a/raw.html"]);
  });

  it("are per user, and the owner deleting one is noted for the next run", async () => {
    await assistant(USER).commit([file("r.md", "mine")]);
    await assistant(OTHER).commit([file("r.md", "theirs", OTHER)]);
    expect((await assistant(OTHER).file("r.md"))?.content).toBe("theirs");
    expect(await assistant(USER).deleteOwnFile("r.md", NOTE)).toBe(true);
    expect(await assistant(USER).deleteOwnFile("r.md", NOTE)).toBe(false);
    expect(await assistant(USER).files()).toEqual([]);
    expect((await assistant(USER).doc("owner", "removed"))?.body).toContain('"file":"r.md"');
    expect(await assistant(OTHER).files()).toHaveLength(1);
  });
});

describe("MCP servers", () => {
  it("are written field by field, listed by name, per user, and removed", async () => {
    await assistant(USER).putMcpServer({ name: "news", url: "https://mcp.news.example/mcp" });
    await assistant(USER).putMcpServer({ name: "alpha", url: "https://a.example/mcp" });
    await assistant(USER).putMcpServer({
      name: "news",
      sealedToken: "sealed",
      tokenLast4: "9xyz",
      tools: '[{"name":"headlines"}]',
      checkedAt: 9,
    });
    await assistant(USER).putMcpServer({ name: "news", enabled: true });
    const servers = await assistant(USER).mcpServers();
    expect(servers.map((s) => s.name)).toEqual(["alpha", "news"]);
    expect(servers[1]).toMatchObject({
      url: "https://mcp.news.example/mcp",
      sealedToken: "sealed",
      tokenLast4: "9xyz",
      enabled: true,
      tools: '[{"name":"headlines"}]',
      checkedAt: 9,
      checkError: null,
    });
    expect(servers[0]).toMatchObject({ enabled: false, tools: "[]" });
    expect(await assistant(OTHER).mcpServers()).toEqual([]);
    expect(await assistant(USER).removeMcpServer("news")).toBe(true);
    expect(await assistant(USER).removeMcpServer("news")).toBe(false);
    expect((await assistant(USER).mcpServers()).map((s) => s.name)).toEqual(["alpha"]);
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
        { _tag: "MemoryPut", memory: memory("k1", "kept", { owner }) },
        { _tag: "SeriesPut", series: series("fg", owner) },
        { ...pointsPut("fg", [[10, 1]]), owner },
        file("r.md", "x", owner),
      ]);
    await assistant(USER).putMcpServer({ name: "news", url: "https://mcp.news.example/mcp" });
    await assistant(USER).deleteAll();
    expect(await assistant(USER).files()).toEqual([]);
    expect(await assistant(OTHER).files()).toHaveLength(1);
    expect(await assistant(USER).mcpServers()).toEqual([]);
    expect(await assistant(USER).series()).toEqual([]);
    expect(await assistant(OTHER).points("fg")).toHaveLength(1);
    expect(await assistant(USER).events()).toEqual([]);
    expect(await assistant(USER).memories()).toEqual([]);
    expect(await assistant(OTHER).memories()).toHaveLength(1);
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
      name: null,
      choreModel: null,
    });
    await assistant(USER).updateSettings({ timeZone: "Europe/Berlin" });
    await assistant(USER).updateSettings({ defaultModel: "openai:gpt-5" });
    await assistant(USER).updateSettings({ name: "Ada" });
    await assistant(USER).updateSettings({ choreModel: "openai:gpt-5-mini" });
    expect(await assistant(USER).settings()).toEqual({
      defaultModel: "openai:gpt-5",
      timeZone: "Europe/Berlin",
      currency: null,
      name: "Ada",
      choreModel: "openai:gpt-5-mini",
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
