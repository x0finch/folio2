import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";
import type { ModelKey } from "@/lib/queries/assistant";

// The assistant's section in Settings: keys go in through a password field and come back only as
// set + last four, a refused key shows the provider's reason, and the default is picked from a list.

const server = vi.hoisted(() => ({
  getFiles: vi.fn().mockResolvedValue([]),
  getFile: vi.fn(),
  saveFile: vi.fn(),
  getModelKeys: vi.fn(),
  saveModelKey: vi.fn(),
  removeModelKey: vi.fn(),
  listModels: vi.fn(),
  setDefaultModel: vi.fn(),
  setChoreModel: vi.fn(),
  getAssistantSettings: vi.fn(),
  getAssistantStatus: vi.fn(),
  setTimeZone: vi.fn(),
  setAssistantCurrency: vi.fn(),
  pauseAssistant: vi.fn(),
  resumeAssistant: vi.fn(),
  getConversation: vi.fn(),
}));

vi.mock("@/lib/server/assistant", () => server);
vi.mock("@tanstack/react-router", async (orig) => ({
  ...(await orig<object>()),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/assistant">{children}</a>,
}));

const { AssistantCard } = await import("@/routes/_authed/-settings/assistant-card");

const SECRET = "sk-ant-api03-very-secret-key-9f3k";

const keys = (anthropic: Partial<ModelKey> = {}): ModelKey[] => [
  {
    provider: "anthropic",
    label: "Anthropic",
    set: false,
    last4: null,
    checkedAt: null,
    ok: null,
    detail: null,
    refusedAt: null,
    refusedBecause: null,
    ...anthropic,
  },
  {
    provider: "openai",
    label: "OpenAI",
    set: false,
    last4: null,
    checkedAt: null,
    ok: null,
    detail: null,
    refusedAt: null,
    refusedBecause: null,
  },
  {
    provider: "openrouter",
    label: "OpenRouter",
    set: false,
    last4: null,
    checkedAt: null,
    ok: null,
    detail: null,
    refusedAt: null,
    refusedBecause: null,
  },
];

const MODELS = [
  {
    provider: "anthropic" as const,
    label: "Anthropic",
    ok: true,
    detail: null,
    models: [{ ref: "anthropic:claude-a", id: "claude-a", name: "Claude A", contextLength: null }],
  },
];

function mount(initial: ModelKey[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  server.getModelKeys.mockResolvedValue(initial);
  server.getAssistantStatus.mockResolvedValue({
    state: "dormant",
    fix: null,
    pausedBecause: null,
    defaultModel: null,
    timeZone: "UTC",
    tokensToday: 1234,
    dailyTokenBudget: 200_000,
  });
  server.getAssistantSettings.mockResolvedValue({
    defaultModel: null,
    choreModel: null,
    timeZone: "UTC",
    timeZoneSet: false,
    currency: "USD",
  });
  server.listModels.mockResolvedValue(MODELS);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(0)}>
        <AssistantCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
}

const row = async (provider: string) =>
  (await waitFor(() => {
    const found = document.querySelector(`[data-provider="${provider}"]`);
    if (!found) throw new Error("not yet");
    return found;
  })) as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("model keys", () => {
  it("a stored key shows as set and its last four, never more", async () => {
    mount(keys({ set: true, last4: "9f3k", ok: true }));
    const anthropic = await row("anthropic");
    expect(within(anthropic).getByText("••••9f3k")).toBeTruthy();
    fireEvent.click(within(anthropic).getByRole("button", { name: "Replace" }));
    const field = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(field.value).toBe("");
  });

  it("a key the provider refused in use says so and since when, not that it is fine", async () => {
    vi.useFakeTimers({ now: 10 * 60_000, toFake: ["Date"] });
    try {
      mount(
        keys({
          set: true,
          last4: "9f3k",
          ok: true,
          refusedAt: 0,
          refusedBecause: "authentication failed (HTTP 401)",
        }),
      );
      const anthropic = await row("anthropic");
      const state = within(anthropic).getByText("Refused 10 minutes ago");
      expect(state.getAttribute("title")).toBe("authentication failed (HTTP 401)");
      expect(within(anthropic).queryByText("••••9f3k")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves through the password field, and the key is gone from the page afterwards", async () => {
    server.saveModelKey.mockResolvedValue({
      provider: "anthropic",
      saved: true,
      ok: true,
      last4: "9f3k",
      detail: null,
    });
    const client = mount(keys());
    fireEvent.click(within(await row("anthropic")).getByRole("button", { name: "Add" }));
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: SECRET } });
    server.getModelKeys.mockResolvedValue(keys({ set: true, last4: "9f3k", ok: true }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(server.saveModelKey).toHaveBeenCalledWith({
        data: { provider: "anthropic", key: SECRET },
      }),
    );
    await waitFor(() => expect(within(document.body).getByText("••••9f3k")).toBeTruthy());
    // The modal lets go of the field once it has closed.
    await waitFor(() => expect(document.body.innerHTML).not.toContain(SECRET));
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(SECRET);
    // The browser's zone went with the first key, so the assistant is not left on UTC.
    expect(server.setTimeZone).toHaveBeenCalledTimes(1);
  });

  it("a key the provider refuses is not stored, and its reason is shown", async () => {
    server.saveModelKey.mockResolvedValue({
      provider: "anthropic",
      saved: false,
      ok: false,
      last4: null,
      detail: "authentication failed (HTTP 401)",
    });
    mount(keys());
    fireEvent.click(within(await row("anthropic")).getByRole("button", { name: "Add" }));
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: SECRET } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Anthropic refused this key: authentication failed (HTTP 401)"),
    ).toBeTruthy();
  });

  it("removes a key only after confirming", async () => {
    server.removeModelKey.mockResolvedValue({ ok: true });
    mount(keys({ set: true, last4: "9f3k", ok: true }));
    fireEvent.click(
      within(await row("anthropic")).getByRole("button", { name: "Remove Anthropic" }),
    );
    expect(server.removeModelKey).not.toHaveBeenCalled();
    expect(await screen.findByText("Remove the Anthropic key?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(server.removeModelKey).toHaveBeenCalledWith({ data: { provider: "anthropic" } }),
    );
  });
});

describe("default model", () => {
  it("is picked from the listed models", async () => {
    server.setDefaultModel.mockResolvedValue({ defaultModel: "anthropic:claude-a" });
    mount(keys({ set: true, last4: "9f3k", ok: true }));
    const picker = await screen.findByRole("combobox", { name: "Default model" });
    await waitFor(() => expect(server.getAssistantStatus).toHaveBeenCalled());
    const statusReads = server.getAssistantStatus.mock.calls.length;
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: "Claude A" }));
    await waitFor(() =>
      expect(server.setDefaultModel).toHaveBeenCalledWith({ data: { ref: "anthropic:claude-a" } }),
    );
    // Readiness follows the default, so the status is read again.
    await waitFor(() =>
      expect(server.getAssistantStatus.mock.calls.length).toBeGreaterThan(statusReads),
    );
  });

  it("a model for small jobs is picked the same way, and cleared back to the default", async () => {
    server.setChoreModel.mockResolvedValue({});
    mount(keys({ set: true, last4: "9f3k", ok: true }));
    const picker = await screen.findByRole("combobox", { name: "Model for small jobs" });
    expect(screen.getByText(/condenses long pages and files/)).toBeTruthy();
    const clear = screen.getByRole("button", { name: "Use the default model for small jobs" });
    expect((clear as HTMLButtonElement).disabled).toBe(true);
    server.getAssistantSettings.mockResolvedValue({
      defaultModel: null,
      choreModel: "anthropic:claude-a",
      timeZone: "UTC",
      timeZoneSet: false,
      currency: "USD",
    });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: "Claude A" }));
    await waitFor(() =>
      expect(server.setChoreModel).toHaveBeenCalledWith({ data: { ref: "anthropic:claude-a" } }),
    );
    await waitFor(() => expect((clear as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(clear);
    await waitFor(() =>
      expect(server.setChoreModel).toHaveBeenLastCalledWith({ data: { ref: null } }),
    );
  });

  it("shows today's use against the budget", async () => {
    mount(keys());
    expect(await screen.findByText("1,234 of 200,000")).toBeTruthy();
  });
});
