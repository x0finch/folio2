import type { AssistantDoc, AssistantEvent, AssistantMessage, AssistantRun } from "@folio/db";
import { describe, expect, it } from "vitest";
import type { OverviewView } from "@/lib/core/portfolio";
import {
  conversationItems,
  pendingApprovals,
  replyOnItsWay,
} from "@/lib/server/assistant/conversation-view";
import { periodOutput } from "@/lib/server/assistant/period-output";
import {
  isTimeZone,
  parseKernelState,
  parseSpentTokens,
  readinessOf,
} from "@/lib/server/assistant/readiness";
import {
  distanceToLiquidationPct,
  HISTORY_MAX_POINTS,
  historyOutput,
  holdingsOutput,
  inCurrency,
  overviewOutput,
  type Reading,
  refreshOutput,
  tokenPriceOutput,
} from "@/lib/server/assistant/tool-output";
import { bubblesOf } from "@/routes/_authed/-assistant/conversation-view";
import { otherFiles, skillFiles } from "@/routes/_authed/-assistant/panel-view";

// The assistant's pure pieces: what it needs before it runs, how the conversation reads, and the
// shapes its tools hand the model.

describe("readiness", () => {
  it("is dormant without keys, needs a default, then a key for the default's provider", () => {
    expect(readinessOf([], "anthropic:claude").state).toBe("dormant");
    expect(readinessOf(["openai"], null).state).toBe("needs-default");
    expect(readinessOf(["openai"], "nonsense").state).toBe("needs-default");
    expect(readinessOf(["openai"], "anthropic:claude")).toMatchObject({
      state: "needs-key",
      fix: expect.stringContaining("Anthropic"),
    });
    expect(readinessOf(["openai", "anthropic"], "anthropic:claude").state).toBe("ready");
  });

  it("reads the kernel's pause and the budget's spend, and treats junk as nothing", () => {
    expect(parseKernelState(undefined)).toEqual({ paused: false });
    expect(parseKernelState('{"paused":true,"reason":"x"}')).toEqual({ paused: true, reason: "x" });
    expect(parseKernelState("not json")).toEqual({ paused: false });
    expect(parseKernelState("null")).toEqual({ paused: false });
    expect(parseSpentTokens('{"tokens":1234}')).toBe(1234);
    expect(parseSpentTokens('{"tokens":"many"}')).toBe(0);
    expect(parseSpentTokens("{")).toBe(0);
    expect(parseSpentTokens(undefined)).toBe(0);
  });

  it("accepts IANA zones only", () => {
    expect(isTimeZone("Europe/Berlin")).toBe(true);
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Mars/Olympus")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });
});

const letter = (id: string, at: number): AssistantEvent => ({
  id,
  owner: "u",
  kind: "message",
  thread: "main",
  provenance: "owner",
  dueAt: at,
  createdAt: at,
  status: "done",
  attempts: 1,
  text: id,
});

const message = (
  id: string,
  at: number,
  extra: Partial<AssistantMessage> = {},
): AssistantMessage => ({
  id,
  owner: "u",
  thread: "main",
  to: "conversation",
  text: id,
  provenance: "self",
  runId: "r",
  reply: true,
  status: "sent",
  attempts: 1,
  dueAt: at,
  createdAt: at,
  ...extra,
});

describe("the conversation", () => {
  it("puts letters before replies of the same moment, hides dropped messages, and pages back", () => {
    const items = conversationItems(
      [letter("q1", 10), letter("q2", 30)],
      [message("a1", 10), message("held", 20, { status: "dropped" }), message("a2", 40)],
      { limit: 10 },
    );
    expect(items.map((item) => item.id)).toEqual(["q1", "a1", "q2", "a2"]);
    expect(
      conversationItems([letter("q1", 10), letter("q2", 30)], [message("a2", 40)], {
        before: 40,
        limit: 1,
      }).map((item) => item.id),
    ).toEqual(["q2"]);
  });

  it("marks what was said in private mode, on both sides", () => {
    const items = conversationItems(
      [{ ...letter("q1", 10), private: true }, letter("q2", 30)],
      [message("a1", 20, { private: true }), message("a2", 40)],
      { limit: 10 },
    );
    expect(items.map((item) => [item.id, "private" in item && item.private])).toEqual([
      ["q1", true],
      ["a1", true],
      ["q2", false],
      ["a2", false],
    ]);
  });

  it("says why a letter went unanswered, by kind, and only when the provider failed or it crashed", () => {
    const run = (
      eventIds: string[],
      status: AssistantRun["status"],
      error?: string,
    ): AssistantRun => ({
      id: "r",
      owner: "u",
      kind: "message",
      thread: "main",
      provenance: "owner",
      eventIds,
      startedAt: 1,
      endedAt: 1,
      status,
      error,
      usage: { inputTokens: 0, outputTokens: 0 },
      toolCalls: [],
      messageIds: [],
      summary: "",
    });
    const items = conversationItems(
      [
        {
          ...letter("dead-500", 1),
          status: "dead",
          reason: "brain retryable: provider unavailable (HTTP 500)",
        },
        { ...letter("crashed", 2), status: "dead", reason: "the run crashed" },
        { ...letter("waits", 3), status: "pending", attempts: 1, dueAt: 90 },
        { ...letter("queued", 4), status: "pending", attempts: 0 },
        { ...letter("answered", 5) },
      ],
      [],
      { limit: 10 },
      {
        // Newest first: the latest run that took "waits" failed on a key.
        runs: [
          run(["waits"], "failed", "brain budget: authentication failed (HTTP 401)"),
          run(["waits"], "ok"),
        ],
      },
    );
    expect(items.map((item) => item.kind === "letter" && item.failure)).toEqual([
      { cause: "unavailable", retryAt: null },
      { cause: "internal", retryAt: null },
      { cause: "key-rejected", retryAt: 90 },
      null,
      null,
    ]);
  });

  it("puts a settled request's decision on the notice that asked for it, and nothing on a pending one", () => {
    const doc = (key: string, body: object, updatedAt: number): AssistantDoc => ({
      owner: "u",
      namespace: "approvals",
      key,
      body: JSON.stringify(body),
      version: 2,
      provenance: "self",
      updatedAt,
    });
    const notice = (id: string, request: string) =>
      message(id, 1, {
        system: true,
        reply: false,
        text: `I will run "t".\nRequest id: ${request}`,
      });
    const items = conversationItems(
      [],
      [notice("n1", "r1"), notice("n2", "r2"), notice("n3", "r3"), message("plain", 2)],
      { limit: 10 },
      {
        approvals: [
          doc("r1", { tool: "t", args: { x: 1 }, status: "denied", requestedAt: 1 }, 50),
          doc(
            "r2",
            { tool: "t", status: "approved", requestedAt: 1, outcome: { ok: false, detail: "no" } },
            60,
          ),
          doc("r3", { tool: "t", status: "pending", requestedAt: 1 }, 1),
        ],
      },
    );
    expect(items.map((item) => item.kind === "message" && item.approval)).toEqual([
      { id: "r1", tool: "t", args: '{"x":1}', status: "denied", decidedAt: 50, ok: null },
      { id: "r2", tool: "t", args: "{}", status: "approved", decidedAt: 60, ok: false },
      null,
      null,
    ]);
  });

  it("lists only pending approval requests, skipping unreadable ones", () => {
    const doc = (key: string, body: string): AssistantDoc => ({
      owner: "u",
      namespace: "approvals",
      key,
      body,
      version: 1,
      provenance: "self",
      updatedAt: 5,
    });
    expect(
      pendingApprovals([
        doc("a", JSON.stringify({ tool: "t", args: { x: 1 }, status: "pending", requestedAt: 3 })),
        doc("b", JSON.stringify({ tool: "t", status: "approved" })),
        doc("c", "{"),
        doc("d", JSON.stringify({ tool: "t", status: "pending", expiresAt: 9 })),
        doc("e", JSON.stringify({ tool: "t", status: "pending", mode: "auto", autoAt: 11 })),
        doc("f", JSON.stringify({ tool: "t", status: "pending", mode: "ask", autoAt: 12 })),
      ]),
    ).toEqual([
      { id: "a", tool: "t", args: '{"x":1}', requestedAt: 3, expiresAt: null, proceedsAt: null },
      { id: "d", tool: "t", args: "{}", requestedAt: 5, expiresAt: 9, proceedsAt: null },
      { id: "e", tool: "t", args: "{}", requestedAt: 5, expiresAt: null, proceedsAt: 11 },
      { id: "f", tool: "t", args: "{}", requestedAt: 5, expiresAt: null, proceedsAt: null },
    ]);
  });
});

const position = (side: "long" | "short", size: number, liquidationPx: number | null) => ({
  coin: "ETH",
  side,
  entryPx: 2_000,
  positionValue: 2_500 * Math.abs(size),
  unrealizedPnl: 100,
  liquidationPx,
  marginUsed: 50,
  size,
});

const overview = (): OverviewView => ({
  holdings: [
    {
      key: "btc",
      token: { id: "btc", symbol: "BTC", name: "Bitcoin", unitPrice: 50_000 },
      totalValue: 75_000,
      totalAmount: 1.5,
      gain24h: { amount: 1_000, pct: 1.351 },
      sources: [
        {
          platform: { id: "x", name: "x" },
          account: { id: "a", label: "Cold" },
          amount: 1.5,
          value: 75_000,
          kind: "spot",
        },
      ],
    },
  ],
  sections: [
    {
      account: { id: "p", label: "Perps" },
      defi: [
        {
          protocol: "Aave",
          rows: [{ id: "r", symbol: "USDC", amount: 5, usdValue: 5 }],
          gain24h: null,
        },
      ],
      perp: {
        equity: { accountValue: 1_000, withdrawable: 500, totalMarginUsed: 50, totalNtlPos: 2_500 },
        positions: [position("long", 1, 2_000)],
      },
    },
  ],
  accountTotals: [],
  totalUsd: 100_000,
  gain24h: { amount: -500, pct: -0.4975 },
  holdingsSubtotal: 75_000,
  defiSubtotal: 5,
});

describe("a reply on its way", () => {
  const NOW = 1_000;

  it("counts a reply that is due or being sent, so the page keeps looking after the run ends", () => {
    expect(replyOnItsWay([{ status: "pending", dueAt: NOW }], NOW)).toBe(true);
    expect(replyOnItsWay([{ status: "sending", dueAt: 0 }], NOW)).toBe(true);
  });

  it("ignores a reply held for later and anything already settled", () => {
    expect(replyOnItsWay([{ status: "pending", dueAt: NOW + 1 }], NOW)).toBe(false);
    expect(
      replyOnItsWay(
        [
          { status: "sent", dueAt: 0 },
          { status: "failed", dueAt: 0 },
          { status: "dropped", dueAt: 0 },
          { status: "unknown", dueAt: 0 },
        ],
        NOW,
      ),
    ).toBe(false);
  });
});

describe("tool output", () => {
  const HOUR = 3_600_000;
  // 3 Dec 2026, 09:00 in Berlin.
  const NOW = Date.UTC(2026, 11, 3, 8);
  const reading = (currency = "USD", usdPerUnit: number | null = 1): Reading => ({
    now: NOW,
    timeZone: "Europe/Berlin",
    currency,
    usdPerUnit: usdPerUnit ?? undefined,
  });

  it("measures the distance to liquidation from the mark price, on either side", () => {
    expect(distanceToLiquidationPct(position("long", 1, 2_000))).toBe(20);
    expect(distanceToLiquidationPct(position("short", -2, 3_000))).toBe(20);
    expect(distanceToLiquidationPct(position("long", 1, null))).toBeNull();
    expect(distanceToLiquidationPct(position("long", 0, 2_000))).toBeNull();
  });

  it("gives every USD figure a twin in the owner's currency at the rate it names, or says it has none", () => {
    const out = inCurrency(
      { net_worth_usd: 100_000, rows: [{ value_usd: 50, share_pct: 50 }] },
      reading("EUR", 1.25),
    );
    expect(out).toEqual({
      currency: {
        code: "EUR",
        usd_per_unit: 1.25,
        note: expect.stringContaining("*_eur"),
      },
      net_worth_usd: 100_000,
      net_worth_eur: 80_000,
      rows: [{ value_usd: 50, value_eur: 40, share_pct: 50 }],
    });
    // A coin as the currency needs more than cents: 100,000 USD at 64,000 USD a BTC.
    expect(inCurrency({ net_worth_usd: 100_000 }, reading("BTC", 64_000))).toMatchObject({
      net_worth_btc: 1.5625,
    });
    expect(inCurrency({ net_worth_usd: 100_000 }, reading("EUR", null))).toEqual({
      currency: { code: "EUR", usd_per_unit: null, note: expect.stringContaining("USD only") },
      net_worth_usd: 100_000,
    });
    expect(inCurrency({ net_worth_usd: 1 }, reading())).toEqual({
      currency: { code: "USD", usd_per_unit: 1 },
      net_worth_usd: 1,
    });
  });

  it("reports net worth with its 24h change, and the age of the oldest synced account, not of one kept by hand", () => {
    const out = overviewOutput(
      {
        overview: overview(),
        accounts: [
          { id: "c", label: "Cold storage", manual: true, syncedAt: NOW },
          { id: "b", label: "Binance", manual: false, syncedAt: NOW - 22 * HOUR },
          { id: "w", label: "Wallet", manual: false, syncedAt: NOW - HOUR },
        ],
      },
      reading(),
    );
    expect(out).toMatchObject({
      as_of: "Thu 3 Dec 2026, 09:00 (Europe/Berlin)",
      net_worth_usd: 100_000,
      net_worth_change_24h_usd: -500,
      net_worth_change_24h_pct: -0.5,
      accounts: 3,
      sync: {
        oldest_synced: "Wed 2 Dec 2026, 11:00 (Europe/Berlin), 22 h ago",
        accounts: [
          { account: "Binance", synced: "Wed 2 Dec 2026, 11:00 (Europe/Berlin), 22 h ago" },
          { account: "Wallet", synced: "Thu 3 Dec 2026, 08:00 (Europe/Berlin), 1 h ago" },
          { account: "Cold storage", synced: "kept by hand, valued now" },
        ],
      },
    });
    expect(out).not.toHaveProperty("change_24h_unknown");
  });

  it("gives no 24h change for data older than a day, and says which account is behind and by how much", () => {
    const accounts = [
      { id: "c", label: "Cold storage", manual: true, syncedAt: NOW },
      { id: "b", label: "Binance", manual: false, syncedAt: NOW - 50 * HOUR },
      { id: "a", label: "Cold", manual: false, syncedAt: NOW - HOUR },
    ];
    expect(overviewOutput({ overview: overview(), accounts }, reading())).toMatchObject({
      net_worth_usd: 100_000,
      net_worth_change_24h_usd: null,
      net_worth_change_24h_pct: null,
      change_24h_unknown: expect.stringMatching(/^Not given, as .*: Binance last synced 2 d ago\./),
    });
    // The BTC row is held only in a fresh account; its price is from two days ago.
    const out = holdingsOutput(
      {
        overview: overview(),
        accounts,
        priceMoves: new Map([["btc", { change24h: 2.345, asOf: NOW - 49 * HOUR }]]),
      },
      10,
      reading(),
    );
    expect(out.holdings[0]).toMatchObject({
      value_change_24h_usd: 1_000,
      price_change_24h_pct: null,
      change_24h_unknown: expect.stringContaining(
        "the price is from Tue 1 Dec 2026, 08:00 (Europe/Berlin), 2 d ago",
      ),
    });
    const behind = holdingsOutput(
      {
        overview: overview(),
        accounts: [{ id: "a", label: "Cold", manual: false, syncedAt: NOW - 25 * HOUR }],
      },
      10,
      reading(),
    );
    expect(behind.holdings[0]).toMatchObject({
      value_change_24h_usd: null,
      value_change_24h_pct: null,
      change_24h_unknown: expect.stringContaining("Cold last synced 25 h ago"),
    });
  });

  it("gives no 24h change when an account's value from 24 h ago is days older, even though it synced just now", () => {
    const fresh = { id: "w", label: "Wallet", manual: false, syncedAt: NOW - HOUR };
    const out = overviewOutput(
      { overview: overview(), accounts: [{ ...fresh, baselineAt: NOW - 72 * HOUR }] },
      reading(),
    );
    expect(out).toMatchObject({
      net_worth_change_24h_usd: null,
      change_24h_unknown: expect.stringContaining(
        "Wallet has no value from about 24 h ago: its last sync before then is 3 d ago",
      ),
    });
    expect(
      overviewOutput(
        { overview: overview(), accounts: [{ ...fresh, baselineAt: NOW - 25 * HOUR }] },
        reading(),
      ).net_worth_change_24h_usd,
    ).toBe(-500);
  });

  it("compares the portfolio at two moments per holding, and leaves a day with no sync unknown", () => {
    const btc = (amount: number, priceUsd: number | null) => ({
      id: "btc",
      symbol: "BTC",
      name: "Bitcoin",
      amount,
      priceUsd,
      valueUsd: priceUsd === null ? null : amount * priceUsd,
    });
    const at = (hoursAgo: number, tokens: ReturnType<typeof btc>[], live = false) => ({
      at: NOW - hoursAgo * HOUR,
      live,
      netWorthUsd: tokens.reduce((sum, token) => sum + (token.valueUsd ?? 0), 0),
      recorded: true,
      tokens,
      oldestSyncAt: live ? null : NOW - (hoursAgo + 2) * HOUR,
      missing: [],
    });
    const out = periodOutput(
      {
        from: at(7 * 24, [btc(1, 50_000)]),
        to: at(0, [btc(1.5, 60_000)], true),
        tokens: ["btc"],
        daily: [
          { ...at(48, [btc(1, 55_000)]), observed: true },
          { ...at(24, [btc(1, 55_000)]), observed: false },
        ],
      },
      reading(),
    );
    expect(out).toMatchObject({
      from: "Thu 26 Nov 2026, 09:00 (Europe/Berlin)",
      to: "now (Thu 3 Dec 2026, 09:00 (Europe/Berlin))",
      from_oldest_sync: "Thu 26 Nov 2026, 07:00 (Europe/Berlin)",
      net_worth: { from_usd: 50_000, to_usd: 90_000, change_usd: 40_000, change_pct: 80 },
      holdings: [
        {
          symbol: "BTC",
          from: { amount: 1, price_usd: 50_000, value_usd: 50_000 },
          to: { amount: 1.5, price_usd: 60_000, value_usd: 90_000 },
          amount_change: 0.5,
          value_change_usd: 40_000,
          value_change_pct: 80,
          price_change_pct: 20,
        },
      ],
      daily: [
        { day: "2026-12-01", net_worth_usd: 55_000, tokens: { BTC: { price_usd: 55_000 } } },
        { day: "2026-12-02", synced: false },
      ],
    });
    // A price unknown at one end is an unknown change, not a fall to zero.
    const unpriced = periodOutput(
      { from: at(24, [btc(1, 50_000)]), to: at(0, [btc(1, null)], true), tokens: [] },
      reading(),
    );
    expect(unpriced.holdings[0]).toMatchObject({ value_change_usd: null, price_change_pct: null });
  });

  it("lists holdings with shares, both 24h moves, DeFi per protocol and perp positions", () => {
    const view = overview();
    const [btc] = view.holdings;
    if (btc) btc.totalAmount = 1.0699999999999998;
    const out = holdingsOutput(
      {
        overview: view,
        accounts: [{ id: "a", label: "Cold", manual: false, syncedAt: NOW - HOUR }],
        priceMoves: new Map([["btc", { change24h: 2.345, asOf: NOW - HOUR }]]),
      },
      10,
      reading(),
    );
    expect(out.holdings).toEqual([
      {
        token_id: "btc",
        symbol: "BTC",
        name: "Bitcoin",
        amount: 1.07,
        priced: true,
        unit_price_usd: 50_000,
        value_usd: 75_000,
        share_of_net_worth_pct: 75,
        value_change_24h_usd: 1_000,
        value_change_24h_pct: 1.35,
        price_change_24h_pct: 2.35,
        accounts: ["Cold"],
      },
    ]);
    expect(out.note).toContain("in no token's amount");
    expect(out.defi).toEqual([
      {
        account: "Perps",
        protocol: "Aave",
        value_usd: 5,
        value_change_24h_usd: null,
        not_known: expect.any(String),
      },
    ]);
    expect(out.perp[0]?.positions[0]).toMatchObject({
      side: "long",
      mark_price_usd: 2_500,
      liquidation_price_usd: 2_000,
      distance_to_liquidation_pct: 20,
    });
    expect(holdingsOutput({ overview: overview(), accounts: [] }, 0, reading())).toMatchObject({
      holdings_shown: 0,
      holdings_total: 1,
    });
  });

  it("a coin with no price is listed as unpriced, never as worth $0", () => {
    const view = overview();
    view.holdings.push({
      key: "zzz",
      token: { id: "zzz", symbol: "ZZZNOPRICE", name: "ZZZNOPRICE", unitPrice: 0 },
      totalValue: 0,
      totalAmount: 42,
      gain24h: null,
      unpriced: true,
      sources: [],
    });
    const out = holdingsOutput({ overview: view, accounts: [] }, 10, reading());
    expect(out.holdings[1]).toMatchObject({
      symbol: "ZZZNOPRICE",
      amount: 42,
      priced: false,
      unit_price_usd: null,
      value_usd: null,
      share_of_net_worth_pct: null,
    });
    expect(out.unpriced_note).toMatch(/^1 holding\(s\) have no price .*unknown, not zero/);
    expect(
      holdingsOutput({ overview: overview(), accounts: [] }, 10, reading()).unpriced_note,
    ).toBeUndefined();
  });

  it("summarises history as one closing point per local day, bounded in number", () => {
    // Two points on 1 Dec in Berlin (a sync and the day's close), one on 2 Dec, and now.
    const series = [
      { t: Date.UTC(2026, 11, 1, 6), total: 100 },
      { t: Date.UTC(2026, 11, 1, 22, 59), total: 100 },
      { t: Date.UTC(2026, 11, 2, 22, 59), total: 120 },
      { t: NOW, total: 110 },
    ];
    const out = historyOutput("7d", { series }, reading());
    expect(out).toMatchObject({
      start_usd: 100,
      end_usd: 110,
      change_usd: 10,
      change_pct: 10,
      min_usd: 100,
      max_usd: 120,
      points: [
        { day: "2026-12-01", net_worth_usd: 100 },
        { day: "2026-12-02", net_worth_usd: 120 },
        { day: "2026-12-03", net_worth_usd: 110 },
      ],
    });
    const long = Array.from({ length: 500 }, (_, i) => ({ t: i * 24 * HOUR, total: 100 + i }));
    expect(historyOutput("all", { series: long }, reading()).points.length).toBeLessThanOrEqual(
      HISTORY_MAX_POINTS,
    );
    expect(historyOutput("7d", { series: [] }, reading())).toMatchObject({
      start_usd: null,
      change_pct: null,
      points: [],
    });
  });

  it("leaves a day with no sync without a value instead of carrying the last one forward", () => {
    // Synced on 1 Dec only; the curve repeats that value on 2 Dec and now.
    const series = [
      { t: Date.UTC(2026, 11, 1, 6), total: 100 },
      { t: Date.UTC(2026, 11, 2, 22, 59), total: 100 },
      { t: NOW, total: 100 },
    ];
    const out = historyOutput("7d", { series, observedAt: [Date.UTC(2026, 11, 1, 6)] }, reading());
    expect(out).toMatchObject({
      points: [
        { day: "2026-12-01", net_worth_usd: 100 },
        { day: "2026-12-02", net_worth_usd: null, synced: false },
        { day: "2026-12-03", net_worth_usd: null, synced: false },
      ],
      note: expect.stringContaining("2 day(s) had no sync"),
      end_note: expect.stringContaining("No account synced today"),
    });
    expect(out.note).toContain("no hourly or overnight values");
  });

  it("ends a range's change at the last sync, and says so, when nothing synced since", () => {
    const series = [
      { t: Date.UTC(2026, 10, 29, 6), total: 90 },
      { t: Date.UTC(2026, 11, 1, 6), total: 100 },
      // Balances of 1 Dec valued at today's prices: not a change that happened by now.
      { t: NOW, total: 130 },
    ];
    const out = historyOutput(
      "7d",
      { series, observedAt: [Date.UTC(2026, 10, 29, 6), Date.UTC(2026, 11, 1, 6)] },
      reading(),
    );
    expect(out).toMatchObject({ start_usd: 90, end_usd: 130, change_usd: 10 });
    expect(out.change_from).toContain("29 Nov");
    expect(out.change_to).toMatch(/1 Dec.*\(the last sync\)$/);
    const synced = historyOutput("7d", { series, observedAt: [NOW] }, reading());
    expect(synced).toMatchObject({ change_usd: 40, change_to: "now" });
    const never = historyOutput("7d", { series, observedAt: [Date.UTC(2026, 10, 1)] }, reading());
    expect(never).toMatchObject({ change_usd: null, change_from: null, change_to: null });
  });

  it("a refresh reports what it knows: still syncing is not synced, and old prices are named old", () => {
    const at = NOW - 60_000;
    const out = refreshOutput(
      {
        accounts: [
          { label: "Main wallet", status: "synced" },
          { label: "Binance", status: "pending" },
        ],
        startedAt: at,
        pricesAsOf: NOW - 2 * 24 * HOUR,
        waitedMs: 60_000,
      },
      reading(),
    );
    expect(out).toMatchObject({
      finished: false,
      accounts: [
        { account: "Main wallet", outcome: "synced" },
        { account: "Binance", outcome: "still syncing" },
      ],
      prices_refreshed: false,
      prices_as_of: expect.stringContaining("2 d ago"),
      message: expect.stringContaining("had not finished after 60 s"),
    });
    const done = refreshOutput(
      {
        accounts: [{ label: "Main wallet", status: "synced" }],
        startedAt: at,
        pricesAsOf: NOW,
        waitedMs: 9_000,
      },
      reading(),
    );
    expect(done).toMatchObject({ finished: true, prices_refreshed: true });
    expect(done.message).toMatch(/^The sync finished\. Prices were refreshed\./);
  });

  it("finds a token by id first, else by symbol in any case, with when its price was taken", () => {
    const tokens = [
      {
        id: "eth-1",
        symbol: "ETH",
        name: "Ether",
        hasLogo: false,
        price: { unitPrice: 3_000, change24h: 2.345, asOf: NOW - 3 * HOUR, stale: true },
      },
      { id: "eth-2", symbol: "eth", name: "Bridged", hasLogo: false },
    ];
    expect(
      tokenPriceOutput(
        [
          {
            ...tokens[0],
            price: { unitPrice: 3_000, change24h: 2.3, asOf: NOW - 30 * HOUR, stale: true },
          },
        ],
        "ETH",
        reading(),
      ).matches[0],
    ).toMatchObject({
      price_change_24h_pct: null,
      price_as_of: "Wed 2 Dec 2026, 03:00 (Europe/Berlin), 30 h ago",
      change_24h_unknown: expect.stringContaining("the price is from"),
    });
    expect(tokenPriceOutput(tokens, "eth-2", reading()).matches.map((m) => m.token_id)).toEqual([
      "eth-2",
    ]);
    expect(tokenPriceOutput(tokens, "Eth", reading()).matches).toEqual([
      {
        token_id: "eth-1",
        symbol: "ETH",
        name: "Ether",
        price_usd: 3_000,
        price_change_24h_pct: 2.35,
        price_as_of: "Thu 3 Dec 2026, 06:00 (Europe/Berlin), 3 h ago",
      },
      {
        token_id: "eth-2",
        symbol: "eth",
        name: "Bridged",
        price_usd: null,
        price_change_24h_pct: null,
        price_as_of: null,
        price_unknown: expect.stringContaining("No market price is cached"),
      },
    ]);
  });
});

describe("what it made", () => {
  it("lists the files it made for the reader, never its own memory or methods", () => {
    const files = ["notes/raw.txt", "skills/weekly.md", "memory/MEMORY.md"].map((path) => ({
      path,
    }));
    expect(otherFiles(files).map((file) => file.path)).toEqual(["notes/raw.txt"]);
    expect(skillFiles(files).map((file) => file.path)).toEqual(["skills/weekly.md"]);
  });
});

describe("an answer's bubbles", () => {
  it("is one bubble per paragraph", () => {
    expect(bubblesOf("Up 4% this week.\n\nMostly price.\n")).toEqual([
      "Up 4% this week.",
      "Mostly price.",
    ]);
  });

  it("keeps a line that introduces a list with the list, and a code block whole", () => {
    expect(bubblesOf("Two things:\n\n- one\n- two\n\n```\na\n\nb\n```")).toEqual([
      "Two things:\n\n- one\n- two",
      "```\na\n\nb\n```",
    ]);
  });

  it("a chart is a bubble of its own, even right after the line that introduces it", () => {
    const chart = '```chart\n{"type":"donut","points":[]}\n```';
    expect(bubblesOf(`Shares by account:\n\n${chart}\n\nAbout even.`)).toEqual([
      "Shares by account:",
      chart,
      "About even.",
    ]);
    expect(bubblesOf(`Here it is\n${chart}\nAbout even.`)).toEqual([
      "Here it is",
      chart,
      "About even.",
    ]);
  });
});
