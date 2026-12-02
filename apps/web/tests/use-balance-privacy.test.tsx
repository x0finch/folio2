import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sensitive } from "@/components/sensitive";
import { HIDE_BALANCES_CACHE_KEY, PEEK_MS } from "@/lib/hooks/balance-privacy";
import { BalancePrivacyProvider, useBalancePrivacy } from "@/lib/hooks/use-balance-privacy";
import { messages } from "@/lib/i18n/messages";
import { readableText } from "./helpers/readable-text";

afterEach(cleanup);
beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Probe() {
  const { hidden } = useBalancePrivacy();
  return <output>{hidden ? "hidden" : "shown"}</output>;
}

function mount(hideBalances: boolean | undefined) {
  const r = render(
    <BalancePrivacyProvider hideBalances={hideBalances}>
      <Probe />
    </BalancePrivacyProvider>,
  );
  return {
    ...r,
    rerenderWith: (next: boolean | undefined) =>
      r.rerender(
        <BalancePrivacyProvider hideBalances={next}>
          <Probe />
        </BalancePrivacyProvider>,
      ),
  };
}

const state = () => screen.getByRole("status").textContent;

describe("cold start: the cache decides the initial value", () => {
  it("no Provider: not masked (an isolated component should not be blurred, nor throw)", () => {
    render(<Probe />);
    expect(state()).toBe("shown");
  });

  it("no cache, server value not yet arrived: masked first (fail-closed)", () => {
    mount(undefined);
    expect(state()).toBe("hidden");
  });

  it("cache is OFF, server value not yet arrived: not masked right away, no flash", () => {
    localStorage.setItem(HIDE_BALANCES_CACHE_KEY, "0");
    mount(undefined);
    expect(state()).toBe("shown");
  });

  it("cache read throws (private window): treated as no cache, fail-closed, no crash", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    mount(undefined);
    expect(state()).toBe("hidden");
  });
});

describe("authoritative server value: calibrates + writes back to the cache", () => {
  it("server says off: not masked, and OFF is written back to the cache (no flash on next cold start)", () => {
    mount(false);
    expect(state()).toBe("shown");
    expect(localStorage.getItem(HIDE_BALANCES_CACHE_KEY)).toBe("0");
  });

  it("cache says off, server says on: server wins, becomes masked, cache synced to ON", () => {
    localStorage.setItem(HIDE_BALANCES_CACHE_KEY, "0");
    mount(true);
    expect(state()).toBe("hidden");
    expect(localStorage.getItem(HIDE_BALANCES_CACHE_KEY)).toBe("1");
  });

  it("authoritative value goes from on to off: unmasked immediately", () => {
    const m = mount(true);
    expect(state()).toBe("hidden");
    m.rerenderWith(false);
    expect(state()).toBe("shown");
    expect(localStorage.getItem(HIDE_BALANCES_CACHE_KEY)).toBe("0");
  });

  it("cache write throws: swallowed, page carries on", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    mount(true);
    expect(state()).toBe("hidden");
  });
});

describe("peeking at one figure", () => {
  function figures() {
    const r = render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC">
        <BalancePrivacyProvider hideBalances>
          <Probe />
          <Sensitive>$1,234.50</Sensitive>
          <Sensitive>$99.00</Sensitive>
        </BalancePrivacyProvider>
      </IntlProvider>,
    );
    const masked = () => screen.getAllByRole("button");
    const readable = () => readableText(r.container);
    return { masked, readable };
  }

  it("a tap shows that figure only; the setting stays on and the rest stays hidden", () => {
    const { masked, readable } = figures();
    expect(readable()).not.toMatch(/\d/);

    fireEvent.click(masked()[0]);

    expect(readable()).toContain("$1,234.50");
    expect(readable()).not.toContain("$99.00");
    expect(state()).toBe("hidden");
  });

  it("ends on its own after the peek time, however busy the pointer is", () => {
    vi.useFakeTimers();
    const { masked, readable } = figures();
    fireEvent.click(masked()[0]);
    act(() => {
      vi.advanceTimersByTime(PEEK_MS - 1);
      window.dispatchEvent(new Event("mousemove"));
    });
    expect(readable()).toContain("$1,234.50");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(readable()).not.toMatch(/\d/);
  });

  it("a second tap hides it again", () => {
    const { masked, readable } = figures();
    fireEvent.click(masked()[0]);
    fireEvent.click(masked()[0]);
    expect(readable()).not.toMatch(/\d/);
  });

  it("the window losing focus ends the peek", () => {
    const { masked, readable } = figures();
    fireEvent.click(masked()[0]);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(readable()).not.toMatch(/\d/);
  });

  it("going to the background ends the peek; coming back does not", () => {
    const { masked, readable } = figures();
    fireEvent.click(masked()[0]);
    const vis = vi.spyOn(document, "visibilityState", "get");

    vis.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(readable()).toContain("$1,234.50");

    vis.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(readable()).not.toMatch(/\d/);
  });

  it("leaving the page (a kept-alive page hidden) ends the peek", () => {
    const page = (mode: "visible" | "hidden"): ReactNode => (
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC">
        <BalancePrivacyProvider hideBalances>
          <Activity mode={mode}>
            <Sensitive>$1,234.50</Sensitive>
          </Activity>
        </BalancePrivacyProvider>
      </IntlProvider>
    );
    const r = render(page("visible"));
    fireEvent.click(screen.getByRole("button"));
    expect(readableText(r.container)).toContain("$1,234.50");

    r.rerender(page("hidden"));
    r.rerender(page("visible"));

    expect(readableText(r.container)).not.toMatch(/\d/);
  });
});
