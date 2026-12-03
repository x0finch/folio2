import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";
import type { ChannelItem, ChannelsView } from "@/lib/queries/assistant";

// The Channels place in Settings as its owner uses it: each channel's state, what is left of its
// secret, and the actions that state allows.

const server = vi.hoisted(() => ({
  getChannels: vi.fn(),
  connectTelegram: vi.fn(),
  newTelegramCode: vi.fn(),
  checkTelegramLink: vi.fn(),
  connectEmail: vi.fn(),
  confirmEmail: vi.fn(),
  connectWebhook: vi.fn(),
  testChannel: vi.fn(),
  setDefaultChannel: vi.fn(),
  disconnectChannel: vi.fn(),
}));
vi.mock("@/lib/server/assistant", () => server);
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("@folio/ui", async (orig) => ({ ...(await orig<object>()), toast }));

const { ChannelsCard } = await import("@/routes/_authed/-settings/channels-card");

const AT = Date.UTC(2026, 11, 1, 9, 30);

const off = (kind: ChannelItem["kind"]): ChannelItem => ({
  kind,
  state: "off",
  isDefault: false,
  shown: null,
  secretLast4: null,
  receives: false,
  linkExpiresAt: null,
  last: null,
});

const view = (over: Partial<ChannelsView> = {}): ChannelsView => ({
  emailAvailable: false,
  inboundAvailable: true,
  channels: [
    {
      ...off("telegram"),
      state: "linked",
      isDefault: true,
      shown: "owner_folio_bot",
      secretLast4: "Z9k1",
      receives: true,
      last: { at: AT - 60_000, status: "sent", reason: null },
    },
    off("email"),
    {
      ...off("webhook"),
      state: "linked",
      shown: "hooks.example.test",
      secretLast4: "alue",
      last: { at: AT, status: "failed", reason: "webhook refused (HTTP 410): gone" },
    },
  ],
  ...over,
});

function mount(locale: "en" | "zh" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC" now={new Date(AT)}>
        <ChannelsCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const row = (kind: string) => document.querySelector(`[data-channel="${kind}"]`) as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
  server.getChannels.mockResolvedValue(view());
});

describe("the owner's channels", () => {
  it("lists each channel with its state and actions", async () => {
    mount();
    await waitFor(() => expect(row("telegram")).not.toBeNull());

    const telegram = within(row("telegram"));
    expect(telegram.getByText("Default")).toBeTruthy();
    expect(
      telegram.getByText("Connected · @owner_folio_bot · token …Z9k1 · you can write to it too"),
    ).toBeTruthy();
    expect(telegram.queryByRole("button", { name: "Make default" })).toBeNull();

    expect(within(row("email")).getByText("Not set up on this server")).toBeTruthy();
    expect(within(row("email")).queryByRole("button", { name: "Connect" })).toBeNull();

    const webhook = within(row("webhook"));
    expect(
      webhook.getByText("Connected · hooks.example.test · signed · secret …alue"),
    ).toBeTruthy();
    expect(
      webhook.getByText("Last message not delivered: webhook refused (HTTP 410): gone"),
    ).toBeTruthy();
    expect(screen.queryByText(/PUBLIC_URL/)).toBeNull();

    server.setDefaultChannel.mockResolvedValue({ kind: "webhook" });
    fireEvent.click(webhook.getByRole("button", { name: "Make default" }));
    await waitFor(() =>
      expect(server.setDefaultChannel).toHaveBeenCalledWith({ data: { kind: "webhook" } }),
    );

    server.testChannel.mockResolvedValue({ ok: false, detail: "chat not found" });
    fireEvent.click(telegram.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not delivered: chat not found"));
  });

  it("offers email once the server can send it, and says when Telegram cannot write back", async () => {
    server.getChannels.mockResolvedValue(view({ emailAvailable: true, inboundAvailable: false }));
    mount("zh");
    await waitFor(() => expect(row("email")).not.toBeNull());
    expect(within(row("email")).getByRole("button", { name: "连接" })).toBeTruthy();
    expect(screen.getByText(/PUBLIC_URL/)).toBeTruthy();
  });
});
