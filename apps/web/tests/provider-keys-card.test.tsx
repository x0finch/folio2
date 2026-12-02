import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";
import { settingsKeys } from "@/lib/queries/keys";

vi.mock("@/lib/server/settings", () => ({
  getDataStats: vi.fn(),
  getProviderKeyStatus: vi.fn(() => new Promise(() => {})),
  getValuationSettings: vi.fn(),
  updateValuationSettings: vi.fn(),
}));

const { ProviderKeysCard } = await import("@/routes/_authed/-settings/provider-keys-card");

function mount(status?: { key: string; label: string; configured: boolean }[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (status) client.setQueryData(settingsKeys.providerKeys(), status);
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(0)}>
        <ProviderKeysCard />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe("ProviderKeysCard", () => {
  it("renders one row per key the server lists, in its order, with its status", () => {
    const { container } = mount([
      { key: "ZERION_API_KEY", label: "Zerion", configured: true },
      { key: "COINSTATS_API_KEY", label: "CoinStats", configured: false },
    ]);
    const rows = [...container.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows).toEqual(["ZerionConfigured", "CoinStatsNot configured"]);
    expect(screen.getByText("Configured").className).toContain("text-foreground");
    expect(screen.getByText("Not configured").className).toContain("text-muted-foreground");
  });

  it("shows a skeleton and no rows until the status arrives", () => {
    const { container } = mount();
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(container.querySelector("li")?.textContent).toBe("");
  });
});
