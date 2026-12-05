import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { AssistantDoc, AssistantEvent, AssistantMessage, AssistantRun } from "../src";
import { FILE_VERSIONS_KEPT } from "../src/domains/assistant";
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
  topic: "Weekly report",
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

describe("memories, goals, the profile and skills from an earlier version", () => {
  const statements = (file: string) =>
    readFileSync(fileURLToPath(new URL(`../drizzle/${file}`, import.meta.url)), "utf8").split(
      "--> statement-breakpoint",
    );
  // The old memory table, made again as migration 0004 made it, so it can be seeded the old way.
  const oldTable = statements("0004_assistant_memories.sql").filter(
    (statement) =>
      statement.includes("CREATE FUNCTION") ||
      statement.includes('CREATE TABLE "assistant_memories"'),
  );
  const conversion = statements("0009_assistant_memory_files.sql");

  const remember = (
    owner: string,
    id: string,
    text: string,
    importance: number,
    expiresAt?: number,
  ) =>
    db.execute(
      sql`INSERT INTO assistant_memories (user_id, id, text, source, importance, expires_at, provenance, created_at, updated_at)
        VALUES (${owner}, ${id}, ${text}, 'owner', ${importance}, ${expiresAt ?? null}, 'self', 1, ${importance})`,
    );
  const old = (namespace: string, key: string, body: string): AssistantDoc => ({
    ...doc(key, 1, body),
    namespace,
  });
  const skill = (name: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      name,
      description: `When to ${name}`,
      body: `Steps of ${name}`,
      tools: [],
      attachments: [],
      enabled: true,
      ...extra,
    });
  const wake = (id: string, payload: unknown) =>
    event(id, { kind: "wake", provenance: "self", payload });

  it("become readable files with an index, and nothing the user kept is lost", async () => {
    for (const statement of oldTable) await db.execute(sql.raw(statement));
    await remember(USER, "m1", "只拿 BTC 和 ETH，不碰永续合约", 5);
    await remember(USER, "m2", "Thinks in EUR", 3, Date.UTC(2027, 0, 31));
    await remember(OTHER, "m3", "Someone else's view", 3);
    await assistant(USER).commit([
      {
        _tag: "FilePut",
        file: {
          owner: USER,
          path: "memory/notes.md",
          content: "Kept before.\n",
          size: 13,
          provenance: "owner",
          updatedAt: 1,
        },
      },
      { _tag: "DocPut", doc: old("goals", "current", "Retire by 2040.") },
      { _tag: "DocPut", doc: old("profile", "owner", "A careful saver.") },
      {
        _tag: "DocPut",
        doc: old(
          "skills",
          "k1",
          skill("Weekly review", { attachments: [{ name: "Sources", text: "coingecko.com" }] }),
        ),
      },
      { _tag: "DocPut", doc: old("skills", "k2", skill("周报", { enabled: false })) },
      { _tag: "DocPut", doc: old("skill-use", "last", "{}") },
      { _tag: "EventInsert", event: wake("w1", { task: "t1", memory: "m1", skill: "k1" }) },
      { _tag: "EventInsert", event: wake("w2", { task: "t2" }) },
    ]);
    for (const statement of conversion) await db.execute(sql.raw(statement));

    const content = async (owner: string, path: string) =>
      (await assistant(owner).file(path))?.content;
    expect(await content(USER, "memory/notes.md")).toBe(
      "Kept before.\n\n- 只拿 BTC 和 ETH，不碰永续合约\n- Thinks in EUR (until 2027-01-31)\n",
    );
    expect(await content(OTHER, "memory/notes.md")).toBe("- Someone else's view\n");
    expect(await content(USER, "memory/goals.md")).toBe("Retire by 2040.\n");
    expect(await content(USER, "memory/profile.md")).toBe("A careful saver.\n");
    expect(await content(USER, "memory/MEMORY.md")).toBe(
      [
        "- [Goals](goals.md): what the user wants their money to achieve",
        "- [Notes](notes.md): what the user said and what you learned about them",
        "- [Profile](profile.md): your understanding of the user",
        "",
      ].join("\n"),
    );
    expect(await content(USER, "skills/weekly-review.md")).toBe(
      "When to Weekly review\n\n# Weekly review\n\nSteps of Weekly review\n\n## Sources\n\ncoingecko.com\n",
    );
    expect(await content(USER, "skills/skill-k2.md")).toContain(
      "# 周报\n\nSteps of 周报\n\nDisabled by the user",
    );
    const size = (await assistant(USER).files()).find(
      (file) => file.path === "memory/notes.md",
    )?.size;
    expect(size).toBe(
      new TextEncoder().encode((await content(USER, "memory/notes.md")) ?? "").length,
    );

    const payloads = (await assistant(USER).events({ kind: "wake" })).map((e) => e.payload);
    expect(payloads).toEqual([
      { task: "t1", requested: true, skill: "weekly-review" },
      { task: "t2" },
    ]);
    for (const namespace of ["goals", "profile", "skills", "skill-use"])
      expect(await assistant(USER).docs(namespace)).toEqual([]);
    await expect(db.execute(sql`SELECT 1 FROM assistant_memories`)).rejects.toThrow();
  });

  it("fold into one memory page: each index line becomes the text it pointed to, nothing is lost", async () => {
    const put = (owner: string, path: string, content: string, updatedAt = 1) => ({
      _tag: "FilePut" as const,
      file: { owner, path, content, size: content.length, provenance: "self" as const, updatedAt },
    });
    await assistant(USER).commit([
      put(
        USER,
        "memory/MEMORY.md",
        "Thinks in EUR.\n- [BTC](btc-long-term.md): long-term view\n- [Gone](gone.md): missing\n",
      ),
      put(USER, "memory/btc-long-term.md", "只拿 BTC 和 ETH\n不碰永续合约\n", 5),
      put(USER, "memory/old/goals.md", "Retire by 2040.\n"),
      put(USER, "skills/weekly.md", "Weekly review\n"),
    ]);
    await assistant(OTHER).commit([put(OTHER, "memory/notes.md", "Someone else's view\n")]);
    for (const statement of statements("0010_assistant_memory_page.sql"))
      await db.execute(sql.raw(statement));

    const paths = async (owner: string) => (await assistant(owner).files()).map((f) => f.path);
    expect(await paths(USER)).toEqual(["memory/MEMORY.md", "skills/weekly.md"]);
    expect((await assistant(USER).file("memory/MEMORY.md"))?.content).toBe(
      "Thinks in EUR.\n只拿 BTC 和 ETH\n不碰永续合约\n- [Gone](gone.md): missing\n\nRetire by 2040.\n",
    );
    expect(await paths(OTHER)).toEqual(["memory/MEMORY.md"]);
    expect((await assistant(OTHER).file("memory/MEMORY.md"))?.content).toBe(
      "Someone else's view\n",
    );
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

  it("are written as they are recorded: defined, added to, a day replaced, and deleted", async () => {
    const { owner: _, ...fg } = series("fg");
    await assistant(USER).putSeries(fg);
    await assistant(USER).putPoints({
      series: "fg",
      keep: 1000,
      points: [
        { at: 10, value: 40 },
        { at: 20, value: 41 },
      ],
    });
    await assistant(USER).putPoints({
      series: "fg",
      keep: 1000,
      replacing: [{ from: 15, to: 25 }],
      points: [{ at: 22, value: 45 }],
    });
    expect(await assistant(USER).points("fg")).toEqual([
      { at: 10, value: 40 },
      { at: 22, value: 45 },
    ]);
    await assistant(USER).putSeries({ ...fg, unit: "index", updatedAt: 9 });
    expect(await assistant(USER).series()).toMatchObject([
      { name: "fg", unit: "index", points: 2 },
    ]);
    expect(await assistant(OTHER).series()).toEqual([]);

    expect(await assistant(USER).deleteSeries("fg")).toBe(true);
    expect(await assistant(USER).deleteSeries("fg")).toBe(false);
    expect(await rows(sql`select * from assistant_series_points`)).toEqual([]);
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
  it("keeps each text of a file written with history, whoever wrote it, and only the newest ones", async () => {
    await assistant(USER).commit([{ ...file("memory/MEMORY.md", "v1"), history: true }]);
    await assistant(USER).putOwnFile("memory/MEMORY.md", "v2", true);
    await assistant(USER).commit([file("memory/MEMORY.md", "unkept")]);
    await assistant(OTHER).commit([
      { ...file("memory/MEMORY.md", "theirs", OTHER), history: true },
    ]);
    const history = await assistant(USER).fileHistory("memory/MEMORY.md");
    expect(history.map((version) => version.provenance)).toEqual(["owner", "self"]);
    const [newest, oldest] = history.map((version) => version.id);
    expect(await assistant(USER).fileVersion("memory/MEMORY.md", oldest ?? 0)).toBe("v1");
    expect(await assistant(USER).fileVersion("memory/MEMORY.md", newest ?? 0)).toBe("v2");
    // Not another user's, and not under another file's name.
    expect(await assistant(OTHER).fileVersion("memory/MEMORY.md", oldest ?? 0)).toBeUndefined();
    expect(await assistant(USER).fileVersion("other.md", oldest ?? 0)).toBeUndefined();

    for (let i = 0; i < FILE_VERSIONS_KEPT; i += 1)
      await assistant(USER).putOwnFile("memory/MEMORY.md", `n${i}`, true);
    const trimmed = await assistant(USER).fileHistory("memory/MEMORY.md");
    expect(trimmed).toHaveLength(FILE_VERSIONS_KEPT);
    expect(trimmed.map((version) => version.id)).not.toContain(newest);
    expect(await assistant(OTHER).fileHistory("memory/MEMORY.md")).toHaveLength(1);
  });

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
        { _tag: "SeriesPut", series: series("fg", owner) },
        { ...pointsPut("fg", [[10, 1]]), owner },
        { ...file("r.md", "x", owner), history: true },
      ]);
    await assistant(USER).putMcpServer({ name: "news", url: "https://mcp.news.example/mcp" });
    await assistant(USER).deleteAll();
    expect(await assistant(USER).files()).toEqual([]);
    expect(await assistant(OTHER).files()).toHaveLength(1);
    expect(await assistant(USER).fileHistory("r.md")).toEqual([]);
    expect(await assistant(OTHER).fileHistory("r.md")).toHaveLength(1);
    expect(await assistant(USER).mcpServers()).toEqual([]);
    expect(await assistant(USER).series()).toEqual([]);
    expect(await assistant(OTHER).points("fg")).toHaveLength(1);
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

  it("removes an event by id, and only its owner's", async () => {
    await assistant(USER).commit([
      { _tag: "EventInsert", event: event("e1") },
      { _tag: "EventInsert", event: event("e2") },
    ]);
    await assistant(OTHER).commit([{ _tag: "EventInsert", event: event("e1", { owner: OTHER }) }]);
    await assistant(USER).commit([{ _tag: "EventDelete", owner: USER, id: "e1" }]);
    expect((await assistant(USER).events()).map((one) => one.id)).toEqual(["e2"]);
    expect((await assistant(OTHER).events()).map((one) => one.id)).toEqual(["e1"]);
  });

  it("an inbound address is found by its token's hash, replaced per watch, and removed", async () => {
    await assistant(USER).putInbox("w1", "hash-a", 1);
    await assistant(OTHER).putInbox("w1", "hash-b", 1);
    expect(await global().inboxByTokenHash("hash-a")).toEqual({ userId: USER, watchId: "w1" });
    expect(await global().inboxByTokenHash("hash-b")).toEqual({ userId: OTHER, watchId: "w1" });
    await assistant(USER).putInbox("w1", "hash-c", 2);
    expect(await global().inboxByTokenHash("hash-a")).toBeUndefined();
    expect(await global().inboxByTokenHash("hash-c")).toEqual({ userId: USER, watchId: "w1" });
    await assistant(USER).removeInbox("w1");
    expect(await global().inboxByTokenHash("hash-c")).toBeUndefined();
    expect(await global().inboxByTokenHash("hash-b")).toEqual({ userId: OTHER, watchId: "w1" });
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
