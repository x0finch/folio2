import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import type {
  AssistantStatus,
  ConversationItem,
  ConversationPage,
  PinView,
} from "@/lib/queries/assistant";
import { assistantKeys } from "@/lib/queries/keys";

// The assistant's screens as the owner sees them: what each run did, a letter that never got out,
// one waiting its turn, stopping a run, the first steps, the settings' stop / reset / export / name,
// and the pins. Only the server functions are stubbed.

const server = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  getConversation: vi.fn(),
  listModels: vi.fn(),
  getAssistantStatus: vi.fn(),
  getAssistantSettings: vi.fn(),
  answerApproval: vi.fn(),
  resumeAssistant: vi.fn(),
  pauseAssistant: vi.fn(),
  stopAssistant: vi.fn(),
  resetAssistant: vi.fn(),
  setAssistantName: vi.fn(),
  setTimeZone: vi.fn(),
  setAssistantCurrency: vi.fn(),
  getModelKeys: vi.fn(),
  saveModelKey: vi.fn(),
  removeModelKey: vi.fn(),
  setDefaultModel: vi.fn(),
  getMemory: vi.fn(),
  getPins: vi.fn(),
  dismissPin: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/server/assistant", () => server);
vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<object>()),
  useNavigate: () => navigate,
  getRouteApi: () => ({ useRouteContext: () => ({ user: { id: "owner-1" } }) }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

const { RunLine } = await import("@/routes/_authed/-assistant/run-line");
const { Conversation, OutgoingItem } = await import("@/routes/_authed/-assistant/conversation");
const { AssistantEmptyState } = await import("@/routes/_authed/-assistant");
const { PinsTab } = await import("@/routes/_authed/-assistant/pins-tab");
const { OverviewPin } = await import("@/routes/_authed/-home/assistant-pins");
const { AssistantReset, AssistantRightNow, AssistantExport, AssistantName } = await import(
  "@/routes/_authed/-settings/assistant-control"
);

const AT = Date.UTC(2026, 11, 1, 8, 0);

type Run = Extract<ConversationItem, { kind: "run" }>;
const run = (over: Partial<Run> = {}): Run => ({
  kind: "run",
  id: "run:1",
  at: AT,
  endedAt: AT + 1_000,
  trigger: "message",
  self: false,
  status: "ok",
  calls: [],
  said: 1,
  note: null,
  private: false,
  ...over,
});

const status = (over: Partial<AssistantStatus> = {}): AssistantStatus => ({
  state: "active",
  fix: null,
  pausedBecause: null,
  defaultModel: "anthropic:claude-a",
  timeZone: "UTC",
  tokensToday: 0,
  dailyTokenBudget: 200_000,
  name: null,
  working: false,
  ...over,
});

const page = (over: Partial<ConversationPage> = {}): ConversationPage => ({
  items: [],
  running: false,
  waiting: 0,
  working: false,
  delivering: false,
  approvals: [],
  ...over,
});

const pin = (over: Partial<PinView> = {}): PinView => ({
  key: "overview",
  place: "overview",
  tokenId: null,
  text: "Cash is idle",
  why: "Most of it sits in USDC.",
  until: AT + 3 * 24 * 60 * 60 * 1000,
  at: AT,
  symbol: null,
  ...over,
});

function wrap(
  children: ReactNode,
  opts: { client?: QueryClient; hide?: boolean; locale?: "en" | "zh" } = {},
) {
  const client = opts.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const locale = opts.locale ?? "en";
  return (
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC" now={new Date(AT)}>
        <BalancePrivacyProvider hideBalances={opts.hide ?? false}>
          <Suspense fallback={<p>loading</p>}>{children}</Suspense>
        </BalancePrivacyProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
  vi.useFakeTimers({ toFake: ["Date"], now: AT });
});
afterEach(() => vi.useRealTimers());

describe("what a run did", () => {
  const calls = [
    {
      name: "get_holdings",
      ok: true,
      args: "{}",
      result: '{"holdings":[{"symbol":"BTC","value_usd":4200}]}',
    },
    { name: "http_get", ok: true, args: '{"url":"https://news.example/a"}', result: '"A page."' },
    {
      name: "http_get",
      ok: false,
      args: '{"url":"https://news.example/b"}',
      result: '"timed out"',
    },
    { name: "write_skill", ok: true, args: '{"name":"weekly"}', result: '{"saved":true}' },
    { name: "brand_new_tool", ok: true, args: null, result: null },
  ];

  it("is one quiet line in plain words, collapsed until opened", () => {
    render(wrap(<RunLine run={run({ calls })} />));
    expect(
      screen.getByText(
        "Looked at your holdings · read 2 pages · wrote a skill · used brand_new_tool · 1 step didn't work",
      ),
    ).toBeTruthy();
    const activity = document.querySelector('[data-kind="run"] [data-state]');
    expect(activity?.getAttribute("data-state")).toBe("closed");
    fireEvent.click(screen.getByRole("button", { name: /Looked at your holdings ·/ }));
    expect(activity?.getAttribute("data-state")).toBe("open");
    // Each call reads as a plain line, not as its kept JSON.
    expect(screen.getByText("https://news.example/a")).toBeTruthy();
    expect(screen.getByText("timed out")).toBeTruthy();
    expect(document.body.textContent).not.toContain('{"url"');
  });

  it("opens on each call with what it asked and got; amounts hide with balances", () => {
    render(wrap(<RunLine run={run({ calls })} />, { hide: true }));
    fireEvent.click(screen.getByRole("button", { name: /Looked at your holdings/ }));
    expect(screen.queryByText("Asked")).toBeNull();
    for (const details of screen.getAllByRole("button", { name: "Details" }))
      fireEvent.click(details);
    expect(screen.getAllByText("Asked").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Didn't work").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("4200");
    expect(
      screen.getAllByRole("button", { name: "Balance hidden — tap to reveal" }).length,
    ).toBeGreaterThan(0);
  });

  it("a long result shows its start, and the rest on demand", () => {
    const long = JSON.stringify("word ".repeat(200));
    render(
      wrap(
        <RunLine
          run={run({ calls: [{ name: "http_get", ok: true, args: "{}", result: long }] })}
        />,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /Read 1 page/ }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const more = screen.getByRole("button", { name: "Show more" });
    const before = document.body.textContent?.length ?? 0;
    fireEvent.click(more);
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
    expect(document.body.textContent?.length ?? 0).toBeGreaterThan(before);
  });

  it("one it started itself says when, and that it had nothing to tell", () => {
    render(wrap(<RunLine run={run({ self: true, trigger: "wake", said: 0 })} />));
    expect(screen.getByText("Checked at 8:00 AM · nothing to tell you")).toBeTruthy();
  });

  it("one the owner stopped says so", () => {
    render(
      wrap(<RunLine run={run({ status: "stopped", calls: [calls[0] as Run["calls"][number]] })} />),
    );
    expect(screen.getByText("Looked at your holdings · stopped")).toBeTruthy();
  });

  it("reads in Chinese too", () => {
    render(
      wrap(
        <RunLine
          run={run({
            self: true,
            trigger: "wake",
            said: 0,
            calls: [calls[1] as Run["calls"][number]],
          })}
        />,
        { locale: "zh" },
      ),
    );
    expect(screen.getByText(/^8:00 查看了一次 · 读了 1 个网页 · 没什么要告诉你的$/)).toBeTruthy();
  });
});

describe("a letter that has not reached the server", () => {
  const letter = {
    id: "sending:1",
    at: AT,
    text: "What changed?",
    model: undefined,
    private: false,
    serverId: null,
  };

  it("that failed says why, and can be sent again or dropped", () => {
    const onRetry = vi.fn();
    const onDiscard = vi.fn();
    render(
      wrap(
        <OutgoingItem
          letter={{ ...letter, status: "failed", failure: "offline" }}
          working={false}
          onRetry={onRetry}
          onDiscard={onDiscard}
        />,
      ),
    );
    expect(screen.getByText("Not sent · you're offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onDiscard).toHaveBeenCalledOnce();
  });

  it("sent while a run is going on is shown as queued", () => {
    render(
      wrap(
        <OutgoingItem
          letter={{ ...letter, status: "sending", failure: null }}
          working
          onRetry={() => {}}
          onDiscard={() => {}}
        />,
      ),
    );
    expect(screen.getByText(/Queued/)).toBeTruthy();
  });
});

describe("the conversation", () => {
  const mount = (first: ConversationPage, st = status()) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(assistantKeys.conversation(), { pages: [first], pageParams: [undefined] });
    client.setQueryData(assistantKeys.models(), []);
    client.setQueryData(assistantKeys.status(), st);
    client.setQueryData(assistantKeys.settings(), {
      defaultModel: st.defaultModel,
      timeZone: "UTC",
      timeZoneSet: true,
      currency: "USD",
    });
    server.getConversation.mockResolvedValue(first);
    server.getAssistantStatus.mockResolvedValue(st);
    server.listModels.mockResolvedValue([]);
    render(wrap(<Conversation status={st} />, { client }));
  };

  const send = (text: string) => {
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: "Enter" });
  };

  it("a letter the server refused stays with its cause, and Retry sends it again", async () => {
    server.sendMessage.mockRejectedValueOnce(new Error("too many are waiting; try again shortly"));
    mount(page());
    send("Anything new?");
    expect(await screen.findByText("Not sent · too many messages are waiting")).toBeTruthy();
    server.sendMessage.mockResolvedValueOnce({ id: "owner:1" });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(server.sendMessage).toHaveBeenCalledTimes(2));
    expect(server.sendMessage.mock.calls[1]?.[0]).toEqual({
      data: { text: "Anything new?", model: undefined, private: false },
    });
  });

  it("names the assistant as its owner named it", () => {
    mount(
      page({
        items: [
          {
            kind: "message",
            id: "m1",
            at: AT,
            text: "Hi.",
            status: "sent",
            system: false,
            reply: false,
            approval: null,
            private: false,
            channel: null,
          },
        ],
      }),
      status({ name: "Ada" }),
    );
    expect(screen.getByText("Ada")).toBeTruthy();
  });

  it("shows what runs did, and hides those lines when asked, remembering it", () => {
    const shown = run({ calls: [{ name: "get_holdings", ok: true, args: "{}", result: "{}" }] });
    mount(page({ items: [shown] }));
    expect(screen.getAllByText("Looked at your holdings").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("switch", { name: "Show what it did" }));
    expect(screen.queryAllByText("Looked at your holdings")).toEqual([]);
    expect(localStorage.getItem("folio_assistant_activity")).toBe("hidden");
  });

  it("while a run is going on, a letter waiting its turn says so, and Stop ends the run", async () => {
    server.stopAssistant.mockResolvedValue({ stopped: true });
    mount(
      page({
        working: true,
        waiting: 1,
        items: [
          {
            kind: "letter",
            id: "l1",
            at: AT,
            text: "And this?",
            status: "pending",
            model: null,
            failure: null,
            private: false,
            secretsRemoved: 0,
            claimed: false,
            channel: null,
          },
        ],
      }),
    );
    expect(screen.getByText(/Queued/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(server.stopAssistant).toHaveBeenCalledOnce());
  });

  it("with nothing going on, there is nothing to stop", () => {
    mount(page());
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("before the assistant can run", () => {
  it("says what it is and walks from no key to the first conversation", () => {
    server.getModelKeys.mockResolvedValue([]);
    render(wrap(<AssistantEmptyState status={status({ state: "dormant", defaultModel: null })} />));
    expect(screen.getByText("Your assistant")).toBeTruthy();
    expect(screen.getByText(/it can't move money/)).toBeTruthy();
    const steps = screen.getAllByRole("listitem").filter((item) => item.dataset.step);
    expect(steps.map((step) => step.dataset.step)).toEqual(["1", "2", "3"]);
    expect(screen.getByText("Add a key from a model provider")).toBeTruthy();
    expect(
      screen.getByText("Say hello: it introduces itself and asks what to call it"),
    ).toBeTruthy();
  });

  it("marks the key step done once a key is in", () => {
    server.getModelKeys.mockResolvedValue([]);
    render(
      wrap(<AssistantEmptyState status={status({ state: "needs-default", defaultModel: null })} />),
    );
    const [first] = screen.getAllByRole("listitem").filter((item) => item.dataset.step === "1");
    expect(first?.dataset.done).toBe("true");
    expect(within(first as HTMLElement).getByText("Done")).toBeTruthy();
  });
});

describe("the settings card", () => {
  it("reset waits for the typed word, then forgets", async () => {
    server.resetAssistant.mockResolvedValue({ reset: true });
    render(wrap(<AssistantReset />));
    fireEvent.click(screen.getByRole("button", { name: "Reset…" }));
    const confirm = await screen.findByRole("button", { name: "Reset" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type reset to confirm"), { target: { value: "rese" } });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Type reset to confirm"), {
      target: { value: "reset" },
    });
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(server.resetAssistant).toHaveBeenCalledWith({ data: { confirm: true } }),
    );
  });

  it("stop is there only while it works, and says what it does", async () => {
    server.stopAssistant.mockResolvedValue({ stopped: true });
    const { unmount } = render(wrap(<AssistantRightNow status={status({ working: false })} />));
    expect((screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Nothing running")).toBeTruthy();
    unmount();
    render(wrap(<AssistantRightNow status={status({ working: true })} />));
    expect(screen.getByText(/Stop ends what it is doing now/)).toBeTruthy();
    expect(screen.getByText(/Pause holds everything until you resume/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(server.stopAssistant).toHaveBeenCalledOnce());
  });

  it("export is one file to download", () => {
    render(wrap(<AssistantExport />));
    const link = screen.getByRole("link", { name: "Download" });
    expect(link.getAttribute("href")).toBe("/api/assistant-export");
    expect(link.hasAttribute("download")).toBe(true);
  });

  it("the name saves on Enter", async () => {
    server.setAssistantName.mockResolvedValue({ name: "Ada" });
    render(wrap(<AssistantName status={status()} />));
    const field = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(field, { target: { value: "Ada" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() =>
      expect(server.setAssistantName).toHaveBeenCalledWith({ data: { name: "Ada" } }),
    );
  });
});

describe("pins", () => {
  const seeded = (pins: PinView[], name: string | null = null) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(assistantKeys.pins(), pins);
    client.setQueryData(assistantKeys.status(), status({ name }));
    server.getPins.mockResolvedValue(pins);
    return client;
  };

  it("the overview's says what, by whom and until when, never its internal reason, and can be dismissed", async () => {
    server.dismissPin.mockResolvedValue({ dismissed: "overview" });
    render(wrap(<OverviewPin />, { client: seeded([pin()], "Ada") }));
    expect(screen.getByText("Cash is idle")).toBeTruthy();
    expect(screen.getByText(/Pinned by Ada/)).toBeTruthy();
    expect(screen.getByText(/Until Dec 4/)).toBeTruthy();
    expect(screen.queryByText(/Most of it sits in USDC/)).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unpin" })));
    expect(server.dismissPin).toHaveBeenCalledWith({ data: { key: "overview" } });
  });

  it("hide balances masks its words", () => {
    render(wrap(<OverviewPin />, { client: seeded([pin()]), hide: true }));
    expect(screen.queryByText("Cash is idle")).toBeNull();
  });

  it("the list shows every pin and where it is", () => {
    render(
      wrap(<PinsTab />, {
        client: seeded([
          pin(),
          pin({
            key: "holding:t1",
            place: "holding",
            tokenId: "t1",
            symbol: "ETH",
            text: "Mostly staked",
          }),
          pin({ key: "holding:t2", place: "holding", tokenId: "t2", text: "Thin market" }),
        ]),
      }),
    );
    expect(screen.getByText("Overview")).toBeTruthy();
    expect(screen.getByText("Beside ETH")).toBeTruthy();
    expect(screen.getByText("Beside a holding")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Unpin" })).toHaveLength(3);
  });

  it("with none, says what pins are", () => {
    render(wrap(<PinsTab />, { client: seeded([]) }));
    expect(screen.getByText(/Nothing pinned/)).toBeTruthy();
  });
});
