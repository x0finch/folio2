import type { TimelineEntry } from "@folio/bot";
import { describe, expect, it } from "vitest";
import type { LiveEvent } from "@/lib/core/assistant-live";
import {
  EMPTY_THREAD,
  pendingLetters,
  reduceThread,
  sendFailureOf,
  type ThreadState,
} from "@/lib/queries/assistant-thread";
import { conversationItems } from "@/lib/server/assistant/conversation-view";
import {
  phrasesOf,
  runOutcome,
  TRACE_PREVIEW_CHARS,
  tracePreview,
  traceText,
} from "@/routes/_authed/-assistant/run-view";

// The pure parts of the thread: which runs it shows and where, how a call reads, and the page's own
// letters and live run between what it sent and what the server lists.

const entry = (over: Partial<TimelineEntry> = {}): TimelineEntry => ({
  runId: "r1",
  at: 2_000,
  kind: "message",
  provenance: "owner",
  status: "ok",
  letters: [],
  summary: "Answered.",
  sent: [],
  private: false,
  toolCalls: [],
  endedAt: 3_000,
  ...over,
});

describe("runs in the thread", () => {
  const kindsOf = (timeline: TimelineEntry[]) =>
    conversationItems([], [], { limit: 50 }, { timeline }).map((item) =>
      item.kind === "run" ? `${item.trigger}${item.self ? "*" : ""}` : item.kind,
    );

  it("shows a run that used a tool or woke by itself, not a plain reply or the introduction", () => {
    expect(
      kindsOf([
        entry({ runId: "plain" }),
        entry({ runId: "tools", at: 1, toolCalls: [{ name: "get_overview", ok: true }] }),
        entry({ runId: "wake", at: 2, kind: "wake", provenance: "self" }),
        entry({ runId: "intro", at: 3, kind: "first-run", provenance: "self" }),
        entry({
          runId: "intro-tools",
          at: 4,
          kind: "first-run",
          provenance: "self",
          toolCalls: [{ name: "get_overview", ok: true }],
        }),
      ]),
    ).toEqual(["message", "wake*", "first-run*"]);
  });

  it("sits after the letter it answers and before its reply, at the same moment", () => {
    const items = conversationItems(
      [
        {
          id: "l1",
          kind: "message",
          provenance: "owner",
          status: "done",
          createdAt: 5,
          dueAt: 5,
          attempts: 1,
          text: "Hi",
        } as Parameters<typeof conversationItems>[0][number],
      ],
      [
        {
          id: "m1",
          text: "Hello.",
          status: "sent",
          createdAt: 5,
          sentAt: 5,
          reply: true,
        } as Parameters<typeof conversationItems>[1][number],
      ],
      { limit: 50 },
      { timeline: [entry({ at: 5, toolCalls: [{ name: "x", ok: true }] })] },
    );
    expect(items.map((item) => item.kind)).toEqual(["letter", "run", "message"]);
  });

  it("counts only what it said itself, and keeps nothing of a private run's note", () => {
    const [run] = conversationItems(
      [],
      [],
      { limit: 50 },
      {
        timeline: [
          entry({
            kind: "wake",
            provenance: "self",
            private: true,
            summary: "secret",
            sent: [
              { id: "a", to: "owner", text: "x", status: "sent", system: true },
              { id: "b", to: "owner", text: "y", status: "sent", system: false },
            ],
          }),
        ],
      },
    );
    expect(run).toMatchObject({ kind: "run", said: 1, note: null, private: true });
  });
});

describe("topics in the thread", () => {
  const letterAt = (id: string, at: number) =>
    ({ id, createdAt: at, text: id, status: "done" }) as Parameters<
      typeof conversationItems
    >[0][number];

  it("heads the first letter of a run whose topic differs from the one before, once", () => {
    const items = conversationItems(
      [letterAt("l1", 1), letterAt("l2", 10), letterAt("l3", 20), letterAt("l4", 30)],
      [],
      { limit: 50 },
      {
        // Newest first, as the timeline is read.
        timeline: [
          entry({ runId: "r4", at: 31, topic: "Taxes", letters: [{ id: "l4", at: 30 }] }),
          entry({ runId: "r3", at: 21, letters: [{ id: "l3", at: 20 }] }),
          entry({ runId: "r2", at: 11, topic: "Rebalancing", letters: [{ id: "l2", at: 10 }] }),
          entry({ runId: "r1", at: 2, topic: "Rebalancing", letters: [{ id: "l1", at: 1 }] }),
        ],
      },
    );
    expect(items.map((item) => (item.kind === "topic" ? `# ${item.text}` : item.id))).toEqual([
      "# Rebalancing",
      "l1",
      "l2",
      "l3",
      "# Taxes",
      "l4",
    ]);
  });
});

describe("what a run made", () => {
  const file = (path: string, updatedAt: number, provenance = "self") =>
    ({ owner: "u", path, size: 1, updatedAt, provenance }) as NonNullable<
      NonNullable<Parameters<typeof conversationItems>[3]>["files"]
    >[number];
  const madeBy = (files: ReturnType<typeof file>[]) =>
    conversationItems(
      [],
      [],
      { limit: 50 },
      {
        timeline: [
          entry({ at: 5, toolCalls: [{ name: "x", ok: true }] }),
          entry({ runId: "r2", at: 9, toolCalls: [{ name: "x", ok: true }] }),
        ],
        files,
      },
    ).map((item) => (item.kind === "run" ? item.made : null));

  it("gives each run the files it wrote, and a file written again to the later run only", () => {
    expect(madeBy([file("reports/b.md", 5), file("reports/a.md", 5), file("log.txt", 9)])).toEqual([
      ["reports/a.md", "reports/b.md"],
      ["log.txt"],
    ]);
  });

  it("leaves out its own notes and methods, and what the owner wrote", () => {
    expect(
      madeBy([
        file("memory/MEMORY.md", 5),
        file("skills/weekly.md", 5),
        file("notes.md", 5, "owner"),
      ]),
    ).toEqual([[], []]);
  });
});

describe("a call, as the owner reads it", () => {
  it("counts calls by what they did, an unknown tool by its own name", () => {
    expect(
      phrasesOf([
        { name: "http_get" },
        { name: "get_holdings" },
        { name: "http_get" },
        { name: "zap" },
        { name: "zip" },
      ]),
    ).toEqual([
      { phrase: "pages", tool: "http_get", count: 2 },
      { phrase: "holdings", tool: "get_holdings", count: 1 },
      { phrase: "used", tool: "zap", count: 1 },
      { phrase: "used", tool: "zip", count: 1 },
    ]);
  });

  it("a channel send reads as one", () => {
    expect(
      phrasesOf([{ name: "channels" }, { name: "send_to_channel" }, { name: "send_to_channel" }]),
    ).toEqual([
      { phrase: "checkedChannels", tool: "channels", count: 1 },
      { phrase: "sentToChannel", tool: "send_to_channel", count: 2 },
    ]);
  });

  it("searches and file work read as what they did, writes and appends together", () => {
    expect(
      phrasesOf([
        { name: "web_search" },
        { name: "web_search" },
        { name: "read_file" },
        { name: "search_files" },
        { name: "write_file" },
        { name: "append_file" },
        { name: "delete_file" },
      ]),
    ).toEqual([
      { phrase: "searchedWeb", tool: "web_search", count: 2 },
      { phrase: "readFiles", tool: "search_files", count: 2 },
      { phrase: "wroteFiles", tool: "append_file", count: 2 },
      { phrase: "deletedFiles", tool: "delete_file", count: 1 },
    ]);
  });

  it("says how a run ended only when it ended otherwise than expected", () => {
    expect(runOutcome({ status: "ok", self: false, said: 0 })).toBeNull();
    expect(runOutcome({ status: "ok", self: true, said: 0 })).toBe("quiet");
    expect(runOutcome({ status: "ok", self: true, said: 1 })).toBeNull();
    expect(runOutcome({ status: "stopped", self: true, said: 0 })).toBe("stopped");
    expect(runOutcome({ status: "failed", self: false, said: 0 })).toBe("unfinished");
  });

  it("reads arguments one field per line, a string as itself, a cut trace as kept", () => {
    expect(traceText('{"url":"https://a.example","days":3}')).toBe(
      "url: https://a.example\ndays: 3",
    );
    expect(traceText('"just text"')).toBe("just text");
    expect(traceText("[1,2]")).toBe("[\n  1,\n  2\n]");
    expect(traceText("{}")).toBeNull();
    expect(traceText(null)).toBeNull();
    expect(traceText('{"cut":"abc…')).toBe('{"cut":"abc…');
  });

  it("previews a long trace up to a break, and says it was cut", () => {
    expect(tracePreview("short")).toEqual({ shown: "short", cut: false });
    const long = "word ".repeat(100);
    const { shown, cut } = tracePreview(long);
    expect(cut).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(TRACE_PREVIEW_CHARS + 1);
    expect(shown.endsWith("word…")).toBe(true);
  });
});

describe("the page's own letters and live run", () => {
  const sent = (state: ThreadState, id: string) =>
    reduceThread(state, {
      type: "send",
      letter: { id, at: 1, text: id, model: undefined, private: false },
    });

  it("keeps a sent letter until the server lists it, a failed one with its cause until retried or dropped", () => {
    let state = sent(sent(EMPTY_THREAD, "a"), "b");
    state = reduceThread(state, { type: "sent", id: "a", serverId: "owner:a" });
    state = reduceThread(state, { type: "fail", id: "b", failure: "offline" });
    expect(pendingLetters(state, new Set()).map((l) => [l.id, l.status, l.failure])).toEqual([
      ["a", "sent", null],
      ["b", "failed", "offline"],
    ]);
    expect(pendingLetters(state, new Set(["owner:a"])).map((l) => l.id)).toEqual(["b"]);
    state = reduceThread(state, { type: "retry", id: "b" });
    expect(state.outgoing[1]).toMatchObject({ status: "sending", failure: null });
    state = reduceThread(state, { type: "discard", id: "b" });
    expect(state.outgoing.map((l) => l.id)).toEqual(["a"]);
  });

  it("drops a private letter the server took once a letter outside private mode erases it", () => {
    let state = reduceThread(EMPTY_THREAD, {
      type: "send",
      letter: { id: "p", at: 1, text: "between us", model: undefined, private: true },
    });
    state = reduceThread(state, { type: "sent", id: "p", serverId: "owner:p" });
    state = sent(state, "n");
    // The server no longer lists the erased letter; it must not come back as waiting.
    expect(pendingLetters(state, new Set()).map((l) => l.id)).toEqual(["n"]);
  });

  it("follows a run from start to end, tool by tool", () => {
    let state = reduceThread(EMPTY_THREAD, {
      type: "live",
      event: { type: "run-started", kind: "wake" },
    });
    state = reduceThread(state, { type: "live", event: { type: "tool", name: "get_overview" } });
    state = reduceThread(state, { type: "live", event: { type: "tool", name: "pin" } });
    expect(state.run).toEqual({ kind: "wake", tools: ["get_overview", "pin"], text: "" });
    expect(reduceThread(state, { type: "live", event: { type: "message" } })).toBe(state);
    expect(reduceThread(state, { type: "live", event: { type: "run-ended" } }).run).toBeNull();
  });

  it("holds the answer as it is written, starts over when told, and keeps it past the run's end until the next one", () => {
    const live = (state: ThreadState, event: LiveEvent) =>
      reduceThread(state, { type: "live", event });
    // A page that opened mid-run missed the beginning: half an answer is not shown.
    expect(live(EMPTY_THREAD, { type: "text", delta: "late" }).run).toBeNull();
    let state = live(EMPTY_THREAD, { type: "run-started", kind: "message" });
    state = live(state, { type: "text", delta: "All goo" });
    state = live(state, { type: "text-reset" });
    state = live(state, { type: "text", delta: "Up 2% " });
    state = live(state, { type: "tool", name: "pin" });
    state = live(state, { type: "text", delta: "this week." });
    expect(state.run?.text).toBe("Up 2% this week.");
    state = live(state, { type: "run-ended" });
    expect([state.run, state.said]).toEqual([null, "Up 2% this week."]);
    expect(live(state, { type: "run-started", kind: "wake" }).said).toBe("");
  });

  it("tells why a send failed", () => {
    expect(sendFailureOf(new Error("x"), false)).toBe("offline");
    expect(sendFailureOf(new TypeError("Failed to fetch"), true)).toBe("offline");
    expect(sendFailureOf(new Error("too many are waiting; try again shortly"), true)).toBe("full");
    expect(sendFailureOf(new Error("Internal"), true)).toBe("refused");
  });
});
