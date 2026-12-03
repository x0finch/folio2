import type { Note } from "@folio/connectors-basic";
import { cleanup, render as rtlRender, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import { NoteIndicator } from "@/components/notes/note-indicator";
import { NoteView } from "@/components/notes/note-view";
import { useLocalizedNote } from "@/components/notes/use-localized-note";
import { BalancePrivacyProvider } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import { readableNumbers } from "./helpers/readable-text";

const render = (ui: ReactElement, opts: { hide?: boolean } = {}) =>
  rtlRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC">
        {opts.hide ? (
          <BalancePrivacyProvider hideBalances>{children}</BalancePrivacyProvider>
        ) : (
          children
        )}
      </IntlProvider>
    ),
  });

afterEach(cleanup);

// Injected formatNumber tags values as <n> to prove numbers are formatted, not String()-ed.
const formatNumber = (n: number) => `<${n}>`;

function renderNote(note: Note) {
  return render(<NoteView note={note} formatNumber={formatNumber} />);
}

describe("<NoteView>", () => {
  it("content string -> plain text", () => {
    renderNote({ title: "Note", content: "Pending funds" });
    expect(screen.getByText("Note")).toBeTruthy();
    expect(screen.getByText("Pending funds")).toBeTruthy();
  });

  it("content NoteRow[] -> numbers via formatNumber + unit", () => {
    renderNote({ title: "Locked", content: [{ label: "ETH", value: 2.5, unit: "ETH" }] });
    expect(screen.getByText("ETH")).toBeTruthy();
    expect(screen.getByText("<2.5> ETH")).toBeTruthy();
  });

  it("string values render as-is (no formatNumber)", () => {
    renderNote({ title: "Receive", content: [{ label: "Next #0", value: "bc1qexample" }] });
    expect(screen.getByText("bc1qexample")).toBeTruthy();
  });

  it("row with href -> external link (new tab + noopener)", () => {
    const { container } = renderNote({
      title: "Distribution",
      content: [{ label: "addr", value: 1, unit: "BTC", href: "https://mempool.space/address/x" }],
    });
    const a = container.querySelector('a[href="https://mempool.space/address/x"]');
    expect(a).toBeTruthy();
    expect(a?.getAttribute("target")).toBe("_blank");
    expect(a?.getAttribute("rel")).toContain("noopener");
  });

  it("hideHeader -> renders only content (no header icon/title)", () => {
    render(
      <NoteView
        note={{ title: "Locked", icon: "warning", content: "held" }}
        formatNumber={formatNumber}
        hideHeader
      />,
    );
    expect(screen.queryByText("Locked")).toBeNull();
    expect(screen.getByText("held")).toBeTruthy();
  });

  it("unknown / missing icon -> no crash (falls back to info)", () => {
    expect(() => {
      renderNote({ title: "NoIcon", content: "text" });
      // @ts-expect-error runtime fallback: unknown icon name degrades to info
      renderNote({ title: "Weird", icon: "nope", content: "text" });
    }).not.toThrow();
    expect(screen.getByText("NoIcon")).toBeTruthy();
    expect(screen.getByText("Weird")).toBeTruthy();
  });
});

describe("<NoteIndicator>", () => {
  it("icon-only trigger (aria-label = section title) + popover NoteView includes the title", () => {
    render(
      <NoteIndicator
        note={{ title: "Frozen", icon: "warning", content: "0.5 ETH · 25%" }}
        formatNumber={formatNumber}
      />,
    );
    // Icon-only trigger exposes the section title via aria-label.
    expect(screen.getByLabelText("Frozen")).toBeTruthy();
    // Popover content stays in the DOM (inert when closed).
    expect(screen.getAllByText("Frozen").length).toBeGreaterThan(0);
    expect(screen.getByText("0.5 ETH · 25%")).toBeTruthy();
  });
});

describe("the note naming wallets a sync couldn't read", () => {
  function Localized({ note }: { note: Note }) {
    const localized = useLocalizedNote()(note);
    return <NoteView note={localized} />;
  }
  const note: Note = {
    title: "Wallets not synced",
    icon: "warning",
    content:
      "USDⓈ-M Futures / COIN-M Futures — showing the last balances read; Funding — check the API key's permissions",
    failedWallets: [
      { wallet: "perp", name: "USDⓈ-M Futures", reason: "transient" },
      { wallet: "perp", name: "COIN-M Futures", reason: "transient" },
      { wallet: "funding", name: "Funding", reason: "auth" },
    ],
  };

  it("is worded in the reader's language, naming each wallet as its tab does", () => {
    const { container } = rtlRender(
      <IntlProvider locale="zh" messages={messages.zh} timeZone="UTC">
        <Localized note={note} />
      </IntlProvider>,
    );
    expect(container.textContent).toBe(
      "钱包未同步永续 —— 显示上次读取的余额; 资金 —— 请检查 API 密钥的权限",
    );
  });

  it("two buckets of one wallet failing differently -> that wallet is named once, never with two sentences", () => {
    const { container } = render(
      <Localized
        note={{
          title: "Buckets not synced",
          content: "",
          failedWallets: [
            { wallet: "earn", name: "Savings", reason: "transient" },
            { wallet: "earn", name: "Staking", reason: "other" },
          ],
        }}
      />,
    );
    expect(container.textContent).toBe(
      "Wallets not synced" + "Earn — showing the last balances read",
    );
  });

  it("the futures note says what is not counted, in the reader's language, with no roadmap talk", () => {
    const { container } = rtlRender(
      <IntlProvider locale="zh" messages={messages.zh} timeZone="UTC">
        <Localized
          note={{ title: "Futures not included", content: "…", says: "futuresNotCounted" }}
        />
      </IntlProvider>,
    );
    expect(container.textContent).toBe(
      "未计入合约" + "未平仓的合约持仓及其未实现盈亏不计入此余额。",
    );
  });

  it("a note the app can't word stays as its upstream wrote it", () => {
    render(<Localized note={{ title: "Unconfirmed", content: "2 deposits pending" }} />);
    expect(screen.getByText("Unconfirmed")).toBeTruthy();
  });
});

describe("notes with hide balances on", () => {
  it("quantities in rows and amounts written into the text are masked; labels and addresses stay", () => {
    const { container } = render(
      <>
        <NoteView
          note={{ title: "Pending", content: [{ label: "Unconfirmed", value: 0.25, unit: "BTC" }] }}
          formatNumber={(n) => String(n)}
        />
        <NoteView note={{ title: "Frozen", content: "0.5 ETH · 25%" }} />
        <NoteView note={{ title: "Receive", content: [{ label: "Next", value: "bc1qexample" }] }} />
      </>,
      { hide: true },
    );
    expect(screen.getByText("Unconfirmed")).toBeTruthy();
    expect(readableNumbers(container, ["bc1qexample"])).toEqual([]);
    expect(screen.getByText("bc1qexample")).toBeTruthy();
  });
});
