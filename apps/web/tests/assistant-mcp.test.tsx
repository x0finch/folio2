import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";
import type { McpServerItem } from "@/lib/queries/assistant";

// The MCP servers place in Settings as its owner uses it: what each server offers, what is left of
// its token, and that only a server whose tools were read can be turned on.

const server = vi.hoisted(() => ({
  getMcpServers: vi.fn(),
  addMcpServer: vi.fn(),
  checkMcpServer: vi.fn(),
  setMcpServerEnabled: vi.fn(),
  removeMcpServer: vi.fn(),
}));
vi.mock("@/lib/server/assistant", () => server);
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("@folio/ui", async (orig) => ({ ...(await orig<object>()), toast }));

const { McpCard } = await import("@/routes/_authed/-settings/mcp-card");

const AT = Date.UTC(2026, 11, 1, 9, 30);

const news: McpServerItem = {
  name: "news",
  url: "https://mcp.example.test/mcp",
  enabled: false,
  tokenLast4: "7x2q",
  tools: [
    { name: "headlines", description: "Latest headlines" },
    { name: "fund_flows", description: "ETF fund flows" },
  ],
  checkedAt: AT,
  checkError: null,
};
const broken: McpServerItem = {
  name: "broken",
  url: "https://down.example.test/mcp",
  enabled: false,
  tokenLast4: null,
  tools: [],
  checkedAt: AT,
  checkError: "the server could not be reached or did not speak MCP",
};

function mount(locale: "en" | "zh" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC" now={new Date(AT)}>
        <McpCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const row = (name: string) => document.querySelector(`[data-mcp="${name}"]`) as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
  server.getMcpServers.mockResolvedValue([news, broken]);
});

describe("the owner's MCP servers", () => {
  it("shows each server's tools and token ending, and turns on only one whose tools were read", async () => {
    mount();
    await waitFor(() => expect(row("news")).not.toBeNull());
    const first = within(row("news"));
    expect(first.getByText("https://mcp.example.test/mcp · token …7x2q · 2 tools")).toBeTruthy();
    expect(first.getByText("headlines")).toBeTruthy();
    expect(first.getByText("fund_flows")).toBeTruthy();
    expect(first.getByText("Off")).toBeTruthy();

    const second = within(row("broken"));
    expect(
      second.getByText("Check failed: the server could not be reached or did not speak MCP"),
    ).toBeTruthy();
    expect(
      (second.getByRole("switch", { name: "Let the assistant use broken" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    server.setMcpServerEnabled.mockResolvedValue({ ...news, enabled: true });
    fireEvent.click(first.getByRole("switch", { name: "Let the assistant use news" }));
    await waitFor(() =>
      expect(server.setMcpServerEnabled).toHaveBeenCalledWith({
        data: { name: "news", enabled: true },
      }),
    );

    server.checkMcpServer.mockResolvedValue(broken);
    fireEvent.click(second.getByRole("button", { name: "Test" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Check failed: the server could not be reached or did not speak MCP",
      ),
    );
  });

  it("adds a server with its token and shows why one was refused", async () => {
    server.getMcpServers.mockResolvedValue([]);
    mount();
    await waitFor(() => expect(screen.getByText("No servers yet.")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Add a server" }));
    fireEvent.change(await screen.findByLabelText("Name (lowercase letters, digits, dashes)"), {
      target: { value: "news" },
    });
    fireEvent.change(screen.getByLabelText("URL"), { target: { value: "http://127.0.0.1/mcp" } });
    fireEvent.change(screen.getByLabelText("Bearer token (optional)"), {
      target: { value: "bench-mcp-token-7x2q" },
    });
    server.addMcpServer.mockRejectedValueOnce(new Error("an address on a private network"));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getByText("an address on a private network")).toBeTruthy());
    expect(server.addMcpServer).toHaveBeenCalledWith({
      data: { name: "news", url: "http://127.0.0.1/mcp", token: "bench-mcp-token-7x2q" },
    });

    fireEvent.change(screen.getByLabelText("URL"), {
      target: { value: "https://mcp.example.test/mcp" },
    });
    server.addMcpServer.mockResolvedValueOnce(news);
    server.getMcpServers.mockResolvedValue([news]);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Added. 2 tools found."));
    await waitFor(() => expect(row("news")).not.toBeNull());
  });

  it("removes a server after asking, in Chinese too", async () => {
    mount("zh");
    await waitFor(() => expect(row("news")).not.toBeNull());
    expect(
      within(row("news")).getByText("https://mcp.example.test/mcp · 令牌 …7x2q · 2 个工具"),
    ).toBeTruthy();
    fireEvent.click(within(row("news")).getByRole("button", { name: "移除 news" }));
    server.removeMcpServer.mockResolvedValue({ name: "news" });
    fireEvent.click(await screen.findByRole("button", { name: "移除" }));
    await waitFor(() =>
      expect(server.removeMcpServer).toHaveBeenCalledWith({ data: { name: "news" } }),
    );
  });
});
