import { SUPPORTED_CURRENCIES } from "@folio/oracle-basic";
import { QueryClient, QueryClientProvider, useSuspenseQuery } from "@tanstack/react-query";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/messages";

// Rates are fetched before the code is written: the code keys the shell query, so writing it first suspends
// the whole shell into a skeleton flash. Picking the current currency sends nothing; a missing rate
// is fetched on the spot; one the upstream cannot give (USD fallback) still writes the code but says so,
// so the click doesn't look ignored.
const { getCurrencyPreference, fetchCurrencyPreference, toastMessage } = vi.hoisted(() => ({
  getCurrencyPreference: vi.fn(),
  fetchCurrencyPreference: vi.fn(),
  toastMessage: vi.fn(),
}));

vi.mock("@/lib/server/preferences", () => ({ getCurrencyPreference, fetchCurrencyPreference }));
vi.mock("@folio/ui", async (orig) => ({
  ...(await orig<object>()),
  toast: { message: toastMessage, error: vi.fn(), success: vi.fn() },
}));

const { CurrencySwitcher } = await import("@/components/currency-switcher");
const { CurrencyProvider, useStoredCurrency } = await import("@/lib/hooks/use-prefer-currency");
const { currencyPreferenceQuery } = await import("@/lib/queries/preferences");

// What the authed shell does: the stored code keys the preference query that feeds the switcher.
function Shell() {
  const { data } = useSuspenseQuery(currencyPreferenceQuery(useStoredCurrency()));
  return (
    <CurrencyProvider value={data}>
      <CurrencySwitcher />
    </CurrencyProvider>
  );
}

const KEY = "folio_currency";
const cur = (code: string) => SUPPORTED_CURRENCIES.find((c) => c.code === code);
const stored = () => localStorage.getItem(KEY);

function mount(inShell = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC">
        <Suspense>{inShell ? <Shell /> : <CurrencySwitcher />}</Suspense>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const trigger = () => utils.container.querySelector('[aria-haspopup="listbox"]') as HTMLElement;
  const option = (code: string) =>
    [...document.querySelectorAll('[role="option"]')].find((o) =>
      o.textContent?.includes(`${code} ${messages.en.Currency[code as "USD"]}`),
    ) as HTMLElement;
  const pick = (code: string) => {
    fireEvent.click(trigger());
    fireEvent.click(option(code));
  };
  return { ...utils, trigger, pick };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe("CurrencySwitcher", () => {
  it("trigger shows the current currency (USD by default)", () => {
    const { trigger } = mount();
    expect(trigger().textContent).toContain("USD Dollar");
  });

  it("pick EUR → fetches the EUR rate first, writes the code after; rate present → no toast", async () => {
    getCurrencyPreference.mockResolvedValue({ currency: cur("EUR"), rate: 1.1 });
    const { pick } = mount();

    pick("EUR");

    await waitFor(() => expect(stored()).toBe("EUR"));
    expect(getCurrencyPreference).toHaveBeenCalledWith({ data: { code: "EUR" } });
    expect(toastMessage).not.toHaveBeenCalled();
  });

  it("code not written until the rate returns (else the shell flashes a skeleton on an empty key)", async () => {
    getCurrencyPreference.mockImplementation(() => new Promise(() => {}));
    const { pick } = mount();

    pick("EUR");

    await waitFor(() => expect(getCurrencyPreference).toHaveBeenCalled());
    expect(stored()).toBeNull();
  });

  it("no rate fetched yet → fetched on the spot, the picker shows EUR at once, no toast", async () => {
    getCurrencyPreference.mockResolvedValue({ currency: cur("USD"), rate: 1 });
    fetchCurrencyPreference.mockResolvedValue({ currency: cur("EUR"), rate: 1.1 });
    const { pick, trigger } = mount(true);
    await waitFor(() => expect(trigger()).not.toBeNull());

    pick("EUR");

    await waitFor(() => expect(trigger().textContent).toContain("EUR Euro"));
    expect(fetchCurrencyPreference).toHaveBeenCalledWith({ data: { code: "EUR" } });
    expect(stored()).toBe("EUR");
    expect(toastMessage).not.toHaveBeenCalled();
  });

  it("upstream has no rate for it either (USD fallback) → code still written, with a toast", async () => {
    getCurrencyPreference.mockResolvedValue({ currency: cur("USD"), rate: 1 });
    fetchCurrencyPreference.mockResolvedValue({ currency: cur("USD"), rate: 1 });
    const { pick } = mount();

    pick("JPY");

    await waitFor(() => expect(stored()).toBe("JPY"));
    expect(toastMessage).toHaveBeenCalledWith(
      messages.en.Currency.noRateYet.replace("{code}", "JPY"),
    );
  });

  it("picking the current currency → no fetch, no write", async () => {
    const { pick } = mount();
    pick("USD");
    await new Promise((r) => setTimeout(r, 0));
    expect(getCurrencyPreference).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });
});
