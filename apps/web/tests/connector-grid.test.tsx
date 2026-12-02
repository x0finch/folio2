import { connectors } from "@folio/connectors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { ConnectorGrid } from "@/components/connector-grid";
import { messages } from "@/lib/i18n/messages";
import { connectorKeys } from "@/lib/queries/keys";

vi.mock("@/lib/server/connectors", () => ({ listConnectors: vi.fn() }));

// The catalog the server builds, minus the logo proxy: groups come from the manifests.
const catalog = Object.fromEntries(
  connectors.map((c) => [c.id, { label: c.label, group: c.group }]),
);

function gridOf(entries: object, locale: "en" | "zh" = "en"): (string | null)[] {
  const client = new QueryClient();
  client.setQueryData(connectorKeys.catalogue(), entries);
  const { container } = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={messages[locale]} timeZone="UTC">
        <ConnectorGrid onSelect={() => {}} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return [...container.querySelectorAll("button, div.col-span-full")].map((el) =>
    el.tagName === "BUTTON"
      ? ([...el.querySelectorAll("span")].at(-1)?.textContent ?? null)
      : `# ${el.textContent}`,
  );
}

describe("ConnectorGrid", () => {
  it("offers the grouped connectors under their headings, in order; the custom source isn't offered", () => {
    expect(gridOf(catalog)).toEqual([
      "# Manual",
      "Manual",
      "# On-chain",
      "EVM",
      "Bitcoin",
      "Solana",
      "Sui",
      "Cosmos",
      "# Exchange",
      "Binance",
      "OKX",
      "Bybit",
      "# Perp DEX",
      "Hyperliquid",
    ]);
  });

  it("drops a heading with nothing under it", () => {
    expect(gridOf({ okx: { label: "OKX", group: "exchange" } })).toEqual(["# Exchange", "OKX"]);
  });

  it("in Chinese, generic words are translated and brands are not", () => {
    const grid = gridOf(
      {
        manual: { label: "Manual", group: "manual" },
        okx: { label: "OKX", group: "exchange" },
      },
      "zh",
    );
    expect(grid).toEqual(["# 手动", "手动", "# 交易所", "OKX"]);
  });
});
