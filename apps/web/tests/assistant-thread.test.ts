import { describe, expect, it } from "vitest";
import {
  type ConversationItem,
  type ConversationPage,
  conversationBusy,
} from "@/lib/queries/assistant";
import {
  approvalArgs,
  budgetSpent,
  splitModelRef,
  threadOf,
  threadTimeZone,
  withoutAnnouncedApprovals,
} from "@/routes/_authed/-assistant/conversation-view";

const message = (id: string, at: number, status = "sent"): ConversationItem =>
  ({ kind: "message", id, at, text: id, status, system: false, reply: true }) as ConversationItem;
const letter = (id: string, at: number): ConversationItem =>
  ({ kind: "letter", id, at, text: id, status: "pending", model: null }) as ConversationItem;
const page = (items: ConversationItem[]): ConversationPage => ({
  items,
  running: false,
  waiting: 0,
  working: false,
  delivering: false,
  approvals: [],
});

describe("the thread", () => {
  it("reads times in the zone set for the assistant, else the browser's, never UTC by default", () => {
    const unset = { timeZone: "UTC", timeZoneSet: false };
    expect(threadTimeZone(unset, "Asia/Shanghai")).toBe("Asia/Shanghai");
    expect(threadTimeZone({ timeZone: "Europe/Berlin", timeZoneSet: true }, "Asia/Shanghai")).toBe(
      "Europe/Berlin",
    );
    expect(threadTimeZone(undefined, "America/New_York")).toBe("America/New_York");
  });

  it("reads oldest first across pages, once per item, without undelivered messages", () => {
    const newest = page([message("b", 2), letter("c", 3), message("held", 4, "pending")]);
    const older = page([message("a", 1), message("b", 2)]);
    expect(threadOf([newest, older]).map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("knows when today's budget has run out", () => {
    expect(budgetSpent({ tokensToday: 299_999, dailyTokenBudget: 200_000 })).toBe(false);
    expect(budgetSpent({ tokensToday: 300_000, dailyTokenBudget: 200_000 })).toBe(true);
  });

  it("splits a model reference, and refuses what is not one", () => {
    expect(splitModelRef("openrouter:anthropic/claude")).toEqual({
      provider: "openrouter",
      model: "anthropic/claude",
    });
    for (const bad of [null, "", "anthropic", "anthropic:", ":model"])
      expect(splitModelRef(bad)).toBeUndefined();
  });
});

describe("a request in plain words", () => {
  it("lists arguments as text, naming them only when there are several", () => {
    expect(approvalArgs('{"text":"Watch BTC"}')).toEqual([{ name: "", value: "Watch BTC" }]);
    expect(approvalArgs('{"toAccount":"Cold","amount":2,"tags":["a"]}')).toEqual([
      { name: "to account", value: "Cold" },
      { name: "amount", value: "2" },
      { name: "tags", value: '["a"]' },
    ]);
    expect(approvalArgs("{}")).toEqual([]);
    expect(approvalArgs("[1]")).toEqual([{ name: "", value: "[1]" }]);
    expect(approvalArgs("not json")).toEqual([{ name: "", value: "not json" }]);
  });
});

describe("an approval waiting on the owner", () => {
  const notice = (id: string, requestId: string): ConversationItem =>
    ({
      kind: "message",
      id,
      at: 1,
      text: `I need your approval to run transfer.\nRequest id: ${requestId}`,
      status: "sent",
      system: true,
      reply: false,
    }) as ConversationItem;

  it("shows as its card only, not also as the notice that asked for it", () => {
    const items = [notice("n1", "r1"), notice("n2", "r2"), message("m", 2), letter("l", 3)];
    expect(withoutAnnouncedApprovals(items, ["r1"]).map((item) => item.id)).toEqual([
      "n2",
      "m",
      "l",
    ]);
  });

  it("keeps the notice once nothing waits on it", () => {
    expect(withoutAnnouncedApprovals([notice("n1", "r1")], [])).toHaveLength(1);
  });
});

describe("whether the conversation is still polled", () => {
  it("stops once nothing is owed", () => {
    expect(conversationBusy(page([]))).toBe(false);
    expect(conversationBusy(undefined)).toBe(false);
  });

  it("goes on while a reply is on its way, though no run is left", () => {
    expect(conversationBusy({ ...page([]), delivering: true })).toBe(true);
  });
});
