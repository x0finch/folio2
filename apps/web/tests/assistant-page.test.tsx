import { SECRET_REMOVED } from "@folio/bot/capabilities";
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
  PendingApproval,
  ProviderModels,
} from "@/lib/queries/assistant";
import { assistantKeys } from "@/lib/queries/keys";
import { readableText } from "./helpers/readable-text";

// The assistant page as its owner sees it: what it says when it cannot run, each kind of message,
// a request's two answers, the composer's keys, and the model a message goes out with.

const server = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  getConversation: vi.fn(),
  listModels: vi.fn(),
  getAssistantStatus: vi.fn(),
  getAssistantSettings: vi.fn(),
  answerApproval: vi.fn(),
  resumeAssistant: vi.fn(),
  setTimeZone: vi.fn(),
  setAssistantCurrency: vi.fn(),
  getModelKeys: vi.fn(),
  getTasks: vi.fn(),
  getFiles: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/server/assistant", () => server);
vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<object>()),
  useNavigate: () => navigate,
  getRouteApi: () => ({ useRouteContext: () => ({ user: { id: "owner-1" } }) }),
}));

const { AssistantEmptyState } = await import("@/routes/_authed/-assistant");
const { ThreadItem, Conversation } = await import("@/routes/_authed/-assistant/conversation");
const { ApprovalCard } = await import("@/routes/_authed/-assistant/approval-card");
const { Composer } = await import("@/routes/_authed/-assistant/composer");

const AT = Date.UTC(2026, 11, 1, 9, 30);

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

const MODELS: ProviderModels[] = [
  {
    provider: "anthropic",
    label: "Anthropic",
    ok: true,
    detail: null,
    models: [
      { ref: "anthropic:claude-a", id: "claude-a", name: "Claude A", contextLength: null },
      { ref: "anthropic:claude-b", id: "claude-b", name: "Claude B", contextLength: null },
    ],
  },
  {
    provider: "openai",
    label: "OpenAI",
    ok: true,
    detail: null,
    models: [{ ref: "openai:gpt-x", id: "gpt-x", name: "GPT X", contextLength: null }],
  },
];

function wrap(children: ReactNode, client = new QueryClient()) {
  return (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(AT)}>
        <Suspense fallback={<p>loading</p>}>{children}</Suspense>
      </IntlProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
  // The thread decides "today" from the clock; only `Date` is faked so `waitFor` keeps real timers.
  vi.useFakeTimers({ toFake: ["Date"], now: AT });
});
afterEach(() => vi.useRealTimers());

describe("when the assistant cannot run", () => {
  it.each([
    ["dormant", null, "Add a model key to start your assistant."],
    ["needs-default", null, "Choose a default model to start your assistant."],
    ["needs-key", "openrouter:some/model", "Your default model needs a OpenRouter key."],
  ] as const)("%s says what is missing and opens the settings that fix it", async (state, model, line) => {
    render(wrap(<AssistantEmptyState status={status({ state, defaultModel: model })} />));
    expect(screen.getByText(line)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(navigate).toHaveBeenCalledWith({ to: "/{-$page}", params: { page: "settings" } });
  });
});

const letter = (over: Partial<Extract<ConversationItem, { kind: "letter" }>> = {}) =>
  ({
    kind: "letter",
    id: "l1",
    at: AT,
    text: "How am I doing?",
    status: "done",
    model: null,
    failure: null,
    private: false,
    files: [],
    ...over,
  }) as ConversationItem;

const reply = (over: Partial<Extract<ConversationItem, { kind: "message" }>> = {}) =>
  ({
    kind: "message",
    id: "m1",
    at: AT,
    text: "Up 3% this week.\nBTC led.",
    status: "sent",
    system: false,
    reply: true,
    approval: null,
    private: false,
    ...over,
  }) as ConversationItem;

describe("each kind of message", () => {
  it("the owner's letter sits on their side, with its time", () => {
    const { container } = render(wrap(<ThreadItem item={letter()} />));
    const row = container.querySelector('[data-kind="letter"]') as HTMLElement;
    expect(row.dataset.from).toBe("user");
    expect(within(row).getByText("How am I doing?")).toBeTruthy();
    expect(row.title).toBe("You · 9:30 AM");
  });

  it("a reply keeps its line breaks and is not marked as unprompted", () => {
    const { container } = render(wrap(<ThreadItem item={reply()} />));
    const row = container.querySelector('[data-kind="message"]') as HTMLElement;
    expect(row.dataset.from).toBe("assistant");
    expect(row.textContent).toContain("Up 3% this week.\nBTC led.");
    expect(row.querySelector("[data-unprompted]")).toBeNull();
  });

  it("what was said in private mode is marked so, on both sides; nothing else is", () => {
    render(
      wrap(
        <>
          <ThreadItem item={letter({ id: "l1", text: "Just between us", private: true })} />
          <ThreadItem item={reply({ id: "m1", text: "Understood.", private: true })} />
          <ThreadItem item={reply({ id: "m2", text: "Noted." })} />
        </>,
      ),
    );
    const marked = (text: string) =>
      screen.getByText(text).closest("[data-kind]")?.querySelector("[data-private]") !== null;
    expect(marked("Just between us")).toBe(true);
    expect(marked("Understood.")).toBe(true);
    expect(marked("Noted.")).toBe(false);
  });

  it("a pasted secret shows as the reader's own words for its removal, not the stored marker", () => {
    const { container } = render(
      wrap(
        <ThreadItem
          item={letter({ text: `my key is ${SECRET_REMOVED}, ok?`, secretsRemoved: 1 } as never)}
        />,
      ),
    );
    const bubble = container.querySelector("[data-slot='message-bubble-content']");
    expect(bubble?.textContent).toBe("my key is (secret removed), ok?");
  });

  it("a topic reads as a heading between exchanges, not as anyone's message", () => {
    const { container } = render(
      wrap(<ThreadItem item={{ kind: "topic", id: "topic:r1", at: 1, text: "Rebalancing" }} />),
    );
    expect(container.querySelector('[data-kind="topic"]')?.textContent).toBe("Rebalancing");
    expect(container.querySelector('[data-slot="message"]')).toBeNull();
  });

  it("a system notice reads as the system, not as the assistant", () => {
    const { container } = render(
      wrap(<ThreadItem item={reply({ system: true, text: "No API key for anthropic." })} />),
    );
    expect(container.querySelector('[data-kind="system"]')?.textContent).toBe(
      "No API key for anthropic.",
    );
    expect(container.querySelector('[data-slot="message"]')).toBeNull();
  });

  it("a letter that will never be answered says so", () => {
    render(wrap(<ThreadItem item={letter({ status: "dead" })} />));
    expect(screen.getByText("Not answered")).toBeTruthy();
  });

  it("a letter the model provider kept failing on says why, then whether it tries again", () => {
    render(
      wrap(
        <>
          <ThreadItem
            item={letter({
              id: "a",
              status: "dead",
              failure: { cause: "unavailable", retryAt: null },
            })}
          />
          <ThreadItem
            item={letter({
              id: "b",
              status: "pending",
              failure: { cause: "rate-limited", retryAt: AT + 60_000 },
            })}
          />
        </>,
      ),
    );
    expect(screen.getByText("Not answered · the model provider is unavailable")).toBeTruthy();
    expect(
      screen.getByText("Trying again at 9:31 AM · the model provider is rate limiting"),
    ).toBeTruthy();
    expect(screen.queryByText("Not answered")).toBeNull();
  });

  it("a retry whose time has gone by no longer names that time", () => {
    render(
      wrap(
        <ThreadItem
          item={letter({
            status: "pending",
            failure: { cause: "unavailable", retryAt: AT - 60_000 },
          })}
        />,
      ),
    );
    expect(
      screen.getByText("Trying again shortly · the model provider is unavailable"),
    ).toBeTruthy();
    expect(screen.queryByText(/Trying again at/)).toBeNull();
  });

  it("an older message shows its date as well", () => {
    const { container } = render(wrap(<ThreadItem item={reply({ at: AT - 3 * 86_400_000 })} />));
    expect((container.querySelector("[data-kind]") as HTMLElement).title).toMatch(
      /· Nov 28, 9:30 AM$/,
    );
  });
});

const approval = (over: Partial<PendingApproval> = {}): PendingApproval => ({
  id: "req-1",
  tool: "propose_goals",
  args: JSON.stringify({ text: "Watch BTC weekly" }),
  requestedAt: AT,
  expiresAt: null,
  proceedsAt: AT + 60 * 60_000,
  ...over,
});

describe("a chart in an answer", () => {
  const block = (json: string) => `Here it is.\n\n\`\`\`chart\n${json}\n\`\`\``;

  it("is drawn with its title instead of shown as JSON; a block it cannot draw stays as written", () => {
    const { container } = render(
      wrap(
        <>
          <ThreadItem
            item={reply({
              id: "m1",
              text: block(
                '{"type":"donut","title":"Where it sits","unit":"%","points":[{"label":"BTC","value":58},{"label":"ETH","value":42}]}',
              ),
            })}
          />
          <ThreadItem item={reply({ id: "m2", text: block('{"type":"radar","points":[]}') })} />
        </>,
      ),
    );
    const charts = container.querySelectorAll("[data-slot='answer-chart']");
    expect(charts).toHaveLength(1);
    expect(within(charts[0] as HTMLElement).getByText("Where it sits")).toBeTruthy();
    expect(within(charts[0] as HTMLElement).getByText("BTC")).toBeTruthy();
    expect(container.textContent).not.toContain('"type":"donut"');
    expect(container.textContent).toContain('"type":"radar"');
  });
});

describe("an answer that links to web pages", () => {
  it("lists them under it by site behind a Sources toggle; an answer with no link has none", () => {
    render(
      wrap(
        <>
          <ThreadItem
            item={reply({
              id: "m1",
              text: "Inflows continued ([Reuters](https://www.reuters.com/markets/etf)).",
            })}
          />
          <ThreadItem item={reply({ id: "m2", text: "Nothing new." })} />
        </>,
      ),
    );
    const toggles = screen.getAllByRole("button", { name: /Sources/ });
    expect(toggles).toHaveLength(1);
    fireEvent.click(toggles[0] as HTMLElement);
    expect(screen.getByText("reuters.com")).toBeTruthy();
    // No favicon: the page must not call the sites an answer cites.
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("copying an answer", () => {
  it("puts the answer as it was written on the clipboard; the owner's own letter has no copy", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(
      wrap(
        <>
          <ThreadItem item={letter({ text: "How am I doing?" })} />
          <ThreadItem item={reply({ text: "**Up 2%** this week.\n\n- BTC leads" })} />
        </>,
      ),
    );
    const buttons = screen.getAllByRole("button", { name: "Copy" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0] as HTMLElement);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("**Up 2%** this week.\n\n- BTC leads"),
    );
    vi.unstubAllGlobals();
  });

  it("a code block has its own copy, of the code alone", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(
      wrap(<ThreadItem item={reply({ text: "Run this:\n\n```sh\ncurl -s example.org\n```" })} />),
    );
    const [inCode] = screen.getAllByRole("button", { name: "Copy" });
    fireEvent.click(inCode as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("curl -s example.org"));
    vi.unstubAllGlobals();
  });

  it("offers no copy while balances are hidden", () => {
    render(
      wrap(
        <BalancePrivacyProvider hideBalances>
          <ThreadItem item={reply({ text: "Net worth 444800 USD\n\n```\n444800\n```" })} />
        </BalancePrivacyProvider>,
      ),
    );
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    // A peek shows the words for a moment; it does not hand them to the clipboard.
    for (const mask of screen.getAllByRole("button", { name: "Balance hidden — tap to reveal" }))
      fireEvent.click(mask);
    expect(screen.getByText("444800")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("a chart's amounts are not readable while balances are hidden", () => {
    const { container } = render(
      wrap(
        <BalancePrivacyProvider hideBalances>
          <ThreadItem
            item={reply({
              text: '```chart\n{"type":"donut","unit":"USD","points":[{"label":"BTC","value":90123},{"label":"ETH","value":30456}]}\n```',
            })}
          />
        </BalancePrivacyProvider>,
      ),
    );
    expect(screen.getByRole("button", { name: "Balance hidden — tap to reveal" })).toBeTruthy();
    expect(readableText(container)).not.toContain("90,123");
  });
});

describe("with balances hidden", () => {
  it("what the assistant says and the amounts it asks to act on are masked until tapped; the owner's own words stay readable", () => {
    const { container } = render(
      wrap(
        <BalancePrivacyProvider hideBalances>
          <ThreadItem item={letter({ text: "Should I sell 2 BTC?" })} />
          <ThreadItem item={reply({ text: 'RESULT:{"net_worth_usd":444800}' })} />
          <ApprovalCard
            approval={approval({
              tool: "set_alert",
              args: JSON.stringify({ above: "120000 USD" }),
            })}
            pending={false}
            onAnswer={() => {}}
          />
        </BalancePrivacyProvider>,
      ),
    );
    const readable = () => readableText(container);
    expect(readable()).toContain("Should I sell 2 BTC?");
    expect(readable()).not.toContain("444800");
    expect(readable()).not.toContain("120000");

    const [message] = screen.getAllByRole("button", { name: "Balance hidden — tap to reveal" });
    fireEvent.click(message);
    expect(readable()).toContain('RESULT:{"net_worth_usd":444800}');
    expect(readable()).not.toContain("120000");
  });
});

describe("a request for approval", () => {
  it("says what would run and when it goes ahead, and answers either way", () => {
    const onAnswer = vi.fn();
    render(wrap(<ApprovalCard approval={approval()} pending={false} onAnswer={onAnswer} />));
    expect(screen.getByText("Wants to change its goals")).toBeTruthy();
    expect(screen.getByText("Watch BTC weekly")).toBeTruthy();
    expect(screen.getByText("Goes ahead at Dec 1, 10:30 AM unless you decline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(onAnswer.mock.calls).toEqual([["approve"], ["deny"]]);
  });

  it("puts an unknown tool and its arguments in plain words, with the deadline to answer by", () => {
    render(
      wrap(
        <ApprovalCard
          approval={approval({
            tool: "move_funds",
            args: JSON.stringify({ toAccount: "Cold", amount: 2 }),
            proceedsAt: null,
            expiresAt: AT + 86_400_000,
          })}
          pending={false}
          onAnswer={() => {}}
        />,
      ),
    );
    expect(screen.getByText("Wants to move funds")).toBeTruthy();
    expect(screen.getByText("to account")).toBeTruthy();
    expect(screen.getByText("Cold")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("Waits for you until Dec 2, 9:30 AM")).toBeTruthy();
  });

  it("once settled, the notice that asked shows the decision and no longer promises to run", () => {
    const notice = (status: "approved" | "denied" | "proceeded", ok: boolean | null) =>
      reply({
        id: `n-${status}`,
        system: true,
        reply: false,
        text: `As you asked, I will run "propose_goals".\nIt will happen at 20:04 unless you say no.\nRequest id: r-${status}`,
        approval: {
          id: `r-${status}`,
          tool: "propose_goals",
          args: JSON.stringify({ text: "Watch BTC weekly" }),
          status,
          decidedAt: AT,
          ok,
        },
      });
    render(
      wrap(
        <>
          <ThreadItem item={notice("denied", null)} />
          <ThreadItem item={notice("approved", true)} />
          <ThreadItem item={notice("proceeded", false)} />
        </>,
      ),
    );
    expect(screen.getByText("You declined this · it will not run")).toBeTruthy();
    expect(screen.getByText("You approved this · Dec 1, 9:30 AM")).toBeTruthy();
    expect(
      screen.getByText("You didn't object · it ran at Dec 1, 9:30 AM · it didn't work"),
    ).toBeTruthy();
    expect(screen.getAllByText("Wanted to change its goals")).toHaveLength(3);
    expect(screen.queryByText(/unless you say no/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("cannot be answered twice while the first answer is on its way", () => {
    render(wrap(<ApprovalCard approval={approval()} pending onAnswer={() => {}} />));
    for (const name of ["Approve", "Decline"])
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the composer", () => {
  const mountComposer = () => {
    const onSend = vi.fn();
    render(
      wrap(
        <Composer
          groups={MODELS}
          pick={undefined}
          defaultModel="anthropic:claude-a"
          onPick={() => {}}
          onSend={onSend}
        />,
      ),
    );
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    const sendButton = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    return { onSend, box, sendButton };
  };

  it("cannot send while empty", () => {
    const { onSend, box, sendButton } = mountComposer();
    expect(sendButton.disabled).toBe(true);
    fireEvent.change(box, { target: { value: "   " } });
    expect(sendButton.disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("Shift+Enter breaks the line, Enter sends the trimmed text and clears the box", () => {
    const { onSend, box, sendButton } = mountComposer();
    fireEvent.change(box, { target: { value: "first line" } });
    const breakLine = fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(breakLine).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: "  first line\nsecond line  " } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("first line\nsecond line", []);
    expect(box.value).toBe("");
  });
});

describe("attaching files to a message", () => {
  const mount = (isPrivate = false) => {
    const onSend = vi.fn();
    const onAttach = vi.fn(async (file: File) => `uploads/${file.name}`);
    render(
      wrap(
        <Composer
          groups={MODELS}
          pick={undefined}
          defaultModel="anthropic:claude-a"
          onPick={() => {}}
          onSend={onSend}
          onAttach={onAttach}
          isPrivate={isPrivate}
          onPrivateChange={() => {}}
        />,
      ),
    );
    return { onSend, onAttach };
  };
  const pick = (name: string) =>
    fireEvent.change(screen.getByLabelText("Add a file", { selector: "input" }), {
      target: { files: [new File(["a,b"], name, { type: "text/csv" })] },
    });
  const box = () => screen.getByRole("textbox", { name: "Message" });

  it("a picked file shows by name and goes with the next message only", async () => {
    const { onSend } = mount();
    pick("trades.csv");
    expect(await screen.findByText("trades.csv")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "Sum these up" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Sum these up", ["uploads/trades.csv"]);
    expect(screen.queryByText("trades.csv")).toBeNull();
    fireEvent.change(box(), { target: { value: "And again" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).toHaveBeenLastCalledWith("And again", []);
  });

  it("a removed file does not go, and one that could not be saved never shows", async () => {
    const { onSend, onAttach } = mount();
    pick("trades.csv");
    fireEvent.click(await screen.findByRole("button", { name: "Remove trades.csv" }));
    onAttach.mockResolvedValueOnce(undefined as never);
    pick("photo.png");
    await waitFor(() => expect(onAttach).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("photo.png")).toBeNull();
    fireEvent.change(box(), { target: { value: "Nothing with it" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Nothing with it", []);
  });

  it("private mode offers no files", () => {
    mount(true);
    expect(screen.queryByLabelText("Add a file", { selector: "input" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add to prompt" })).toBeNull();
  });
});

describe("a message being written", () => {
  const mount = (isPrivate = false) =>
    render(
      wrap(
        <Composer
          groups={MODELS}
          pick={undefined}
          defaultModel="anthropic:claude-a"
          onPick={() => {}}
          onSend={() => {}}
          isPrivate={isPrivate}
          onPrivateChange={() => {}}
          draftOf="u1"
        />,
      ),
    );
  const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  afterEach(() => sessionStorage.clear());

  it("is still there when the composer comes back, and gone once sent", () => {
    const first = mount();
    fireEvent.change(box(), { target: { value: "Half a thought" } });
    first.unmount();
    const second = mount();
    expect(box().value).toBe("Half a thought");
    fireEvent.keyDown(box(), { key: "Enter" });
    second.unmount();
    mount();
    expect(box().value).toBe("");
  });

  it("is not kept in private mode, and turning private mode on drops what was kept", () => {
    const open = mount();
    fireEvent.change(box(), { target: { value: "Ordinary words" } });
    fireEvent.click(screen.getByRole("button", { name: "Private mode" }));
    open.unmount();
    const hidden = mount(true);
    expect(box().value).toBe("");
    fireEvent.change(box(), { target: { value: "Between us" } });
    hidden.unmount();
    mount();
    expect(box().value).toBe("");
  });
});

describe("a letter with files", () => {
  it("lists the files under the owner's words", () => {
    const { container } = render(
      wrap(<ThreadItem item={letter({ text: "Sum these up", files: ["uploads/trades.csv"] })} />),
    );
    expect(screen.getByText("Sum these up")).toBeTruthy();
    expect(container.querySelector('[data-attachment="uploads/trades.csv"]')?.textContent).toBe(
      "trades.csv",
    );
  });
});

describe("a conversation", () => {
  const page = (over: Partial<ConversationPage> = {}): ConversationPage => ({
    items: [letter({ id: "l0", text: "Hi" }), reply({ id: "m0", text: "Hello." })],
    running: false,
    waiting: 0,
    working: false,
    delivering: false,
    approvals: [],
    ...over,
  });

  const mountConversation = (first: ConversationPage, st = status()) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(assistantKeys.conversation(), {
      pages: [first],
      pageParams: [undefined],
    });
    client.setQueryData(assistantKeys.models(), MODELS);
    client.setQueryData(assistantKeys.status(), st);
    client.setQueryData(assistantKeys.settings(), {
      defaultModel: st.defaultModel,
      timeZone: "Europe/Berlin",
      timeZoneSet: true,
      currency: "USD",
    });
    server.getConversation.mockResolvedValue(first);
    server.getAssistantStatus.mockResolvedValue(st);
    server.listModels.mockResolvedValue(MODELS);
    render(wrap(<Conversation status={st} />, client));
    return client;
  };

  it("sends a message with the model picked for the conversation, and remembers the pick", async () => {
    // Still in flight: what shows is the page's own copy of the letter.
    server.sendMessage.mockReturnValue(new Promise(() => {}));
    mountConversation(page());
    const picker = screen.getByRole("combobox", { name: "Choose model" });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: "GPT X" }));
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "What changed?" } });
    fireEvent.keyDown(box, { key: "Enter" });

    await waitFor(() =>
      expect(server.sendMessage).toHaveBeenCalledWith({
        data: { text: "What changed?", model: "openai:gpt-x", private: false },
      }),
    );
    expect(localStorage.getItem("folio_assistant_model:owner-1")).toBe("openai:gpt-x");
    expect(screen.getByText("What changed?")).toBeTruthy();
    expect(screen.getByLabelText("Thinking…")).toBeTruthy();
  });

  it("goes out without a model, so the default applies, until one is picked", async () => {
    server.sendMessage.mockResolvedValue({ id: "owner:1" });
    mountConversation(page());
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "Hi again" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() =>
      expect(server.sendMessage).toHaveBeenCalledWith({
        data: { text: "Hi again", model: undefined, private: false },
      }),
    );
  });

  it("a remembered pick the keys can no longer use falls back to the default", async () => {
    localStorage.setItem("folio_assistant_model:owner-1", "openrouter:gone");
    server.sendMessage.mockResolvedValue({ id: "owner:1" });
    mountConversation(page());
    expect((screen.getByRole("combobox", { name: "Choose model" }) as HTMLInputElement).value).toBe(
      "Claude A",
    );
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "Still there?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() =>
      expect(server.sendMessage).toHaveBeenCalledWith({
        data: { text: "Still there?", model: undefined, private: false },
      }),
    );
  });

  it("shows it is thinking while a letter waits, and stops polling once answered", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const busy = page({ waiting: 1 });
    mountConversation(busy);
    expect(screen.getByLabelText("Thinking…")).toBeTruthy();
    server.getConversation.mockResolvedValue(page());
    await act(() => vi.advanceTimersByTimeAsync(2_500));
    await waitFor(() => expect(screen.queryByLabelText("Thinking…")).toBeNull());
    const calls = server.getConversation.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(server.getConversation.mock.calls.length).toBe(calls);
  });

  it("between tries it does not claim to be thinking: the letter says why it waits", () => {
    mountConversation(
      page({
        items: [
          letter({
            id: "l0",
            status: "pending",
            failure: { cause: "unavailable", retryAt: AT + 30_000 },
          }),
        ],
        waiting: 1,
      }),
    );
    expect(
      // Berlin, the zone set for the assistant, not UTC.
      screen.getByText("Trying again at 10:30 AM · the model provider is unavailable"),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Thinking…")).toBeNull();
  });

  it("answers a pending request from the thread", async () => {
    server.answerApproval.mockResolvedValue({ result: "accepted" });
    mountConversation(page({ approvals: [approval()] }));
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() =>
      expect(server.answerApproval).toHaveBeenCalledWith({
        data: { id: "req-1", decision: "deny" },
      }),
    );
  });

  it("says when it is paused, and resumes on request", async () => {
    server.resumeAssistant.mockResolvedValue({ paused: false });
    mountConversation(page(), status({ state: "paused", pausedBecause: "paused by you" }));
    expect(screen.getByText("Paused")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(server.resumeAssistant).toHaveBeenCalled());
  });

  it("a letter sent while paused is not shown as being thought about: it waits for the resume", () => {
    mountConversation(
      page({ items: [letter({ id: "l1", text: "Still there?", status: "pending" })], waiting: 1 }),
      status({ state: "paused", pausedBecause: "paused by you" }),
    );
    expect(screen.queryByLabelText("Thinking…")).toBeNull();
    expect(
      screen.getByText("Paused — your message will be answered once you resume."),
    ).toBeTruthy();
  });

  it("in private mode a message goes out private, the box says so, and the thread marks it", async () => {
    server.sendMessage.mockReturnValue(new Promise(() => {}));
    mountConversation(page());
    const toggle = screen.getByRole("button", { name: "Private mode" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const box = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(box.placeholder).toBe(
      "Private message · not remembered, cleared when you next write normally",
    );
    fireEvent.change(box, { target: { value: "Between us" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() =>
      expect(server.sendMessage).toHaveBeenCalledWith({
        data: { text: "Between us", model: undefined, private: true },
      }),
    );
    const sent = screen.getByText("Between us").closest("[data-kind='letter']") as HTMLElement;
    expect(within(sent).getByText("Private")).toBeTruthy();
  });

  it("switches from the thread to its tasks and back, with no side panel", async () => {
    server.getTasks.mockReturnValue(new Promise(() => {}));
    mountConversation(page());
    for (const name of ["Chat", "Tasks", "Made"])
      expect(screen.getByRole("tab", { name })).toBeTruthy();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    fireEvent.click(screen.getByRole("tab", { name: "Tasks" }));
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(document.querySelector("[data-view='tasks']")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toBeTruthy();
  });

  it("says when today's budget is spent", () => {
    mountConversation(page(), status({ tokensToday: 300_000 }));
    expect(
      screen.getByText("Today's budget for its own work is spent. It still answers you."),
    ).toBeTruthy();
  });
});
