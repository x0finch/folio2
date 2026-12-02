import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { IntlProvider } from "use-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OverriddenCheck, PickedToken } from "@/components/manual-activity-modal";
import { messages } from "@/lib/i18n/messages";

// Submit only initiates: in-flight state and the outcome come back from the parent's mutation via
// props, so a throwing server fn can no longer escape as an unhandled rejection with no message.
vi.mock("@/lib/server/tokens", () => ({ getTokenPrice: vi.fn() }));

const { ManualActivityModal } = await import("@/components/manual-activity-modal");

const TOKEN: PickedToken = { symbol: "BTC", unitPrice: 65000, logo: undefined, ticket: undefined };

function mount(props: {
  pending?: boolean;
  submitResult?: "over" | "failed" | null;
  onSubmit?: (drafts: unknown[]) => void;
  overridden?: OverriddenCheck;
}) {
  const onSubmit = props.onSubmit ?? vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (submitResult: "over" | "failed" | null, submitError?: unknown) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC" now={new Date(0)}>
        <ManualActivityModal
          open
          defaultToken={TOKEN}
          lockToken
          onClose={vi.fn()}
          onSubmit={onSubmit}
          pending={props.pending ?? false}
          submitResult={submitResult}
          submitError={submitError}
          overridden={props.overridden}
        />
      </IntlProvider>
    </QueryClientProvider>
  );
  const utils = render(tree(props.submitResult ?? null));
  // What the parent hands back once the submit settles.
  const settle = (submitResult: "over" | "failed" | null, submitError?: unknown) =>
    utils.rerender(tree(submitResult, submitError));
  const submitBtn = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === messages.en.Activity.submit,
    ) as HTMLButtonElement;
  const amount = () => document.querySelector('input[inputmode="decimal"]') as HTMLInputElement;
  const tab = (label: string) =>
    [...document.querySelectorAll("[role=tab]")].find((b) => b.textContent?.includes(label));
  const submitWith = async (value: string) => {
    fireEvent.change(amount(), { target: { value } });
    await waitFor(() => expect(submitBtn().disabled).toBe(false));
    fireEvent.click(submitBtn());
  };
  return {
    ...utils,
    submitBtn,
    amount,
    onSubmit,
    settle,
    tab,
    submitWith,
    text: () => document.body.textContent ?? "",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = "";
});

describe("Manual activity modal", () => {
  it("fill in amount and submit -> fires once, does not await", async () => {
    const onSubmit = vi.fn();
    const { submitBtn, amount } = mount({ onSubmit });

    fireEvent.change(amount(), { target: { value: "1.5" } });
    await waitFor(() => expect(submitBtn().disabled).toBe(false));
    fireEvent.click(submitBtn());

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0][0]).toMatchObject({ kind: "set", amount: 1.5 });
  });

  it("submit button disabled while pending", async () => {
    const onSubmit = vi.fn();
    const { submitBtn, amount } = mount({ pending: true, onSubmit });

    fireEvent.change(amount(), { target: { value: "1.5" } });
    expect(submitBtn().disabled).toBe(true);
    fireEvent.click(submitBtn());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("oversold and write failure show different messages", async () => {
    const over = mount({});
    await over.submitWith("1.5");
    over.settle("over");
    expect(over.text()).toContain(messages.en.Activity.reduceTooMuch);
    expect(over.text()).not.toContain(messages.en.Accounts.actionFailed);
    over.unmount();
    document.body.innerHTML = "";

    const failed = mount({});
    await failed.submitWith("1.5");
    failed.settle("failed", new Error("boom"));
    expect(failed.text()).toContain(messages.en.Accounts.actionFailed);
    expect(failed.text()).not.toContain(messages.en.Activity.reduceTooMuch);
  });

  it("a date the server refuses → says why, not just that it failed", async () => {
    const { submitWith, settle, text } = mount({});
    await submitWith("1.5");

    settle("failed", Object.assign(new Error("[...]"), { code: "futureDate" }));

    expect(text()).toContain(messages.en.Errors.futureDate);
    expect(text()).not.toContain(messages.en.Accounts.actionFailed);
  });

  it("an error stops showing once the form changes (e.g. switching Reduce to Increase)", async () => {
    const { submitWith, settle, text, tab } = mount({});
    await submitWith("1.5");
    settle("over");
    expect(text()).toContain(messages.en.Activity.reduceTooMuch);

    fireEvent.click(tab(messages.en.Activity.add) as HTMLElement);

    expect(text()).not.toContain(messages.en.Activity.reduceTooMuch);
  });

  it("an amount that isn't taken says why: comma, zero, negative", () => {
    const { amount, text, submitBtn, tab } = mount({});
    fireEvent.click(tab(messages.en.Activity.add) as HTMLElement);
    const issues = messages.en.Activity.issue;

    fireEvent.change(amount(), { target: { value: "0,5" } });
    expect(text()).toContain(issues.comma);
    fireEvent.change(amount(), { target: { value: "0" } });
    expect(text()).toContain(issues.notPositive);
    fireEvent.change(amount(), { target: { value: "-1" } });
    expect(text()).toContain(issues.negative);
    expect(submitBtn().disabled).toBe(true);
  });

  it("dated before a later Adjust of the token → says the entry won't change the holding", () => {
    const { text } = mount({ overridden: () => true });
    expect(text()).toContain(messages.en.Activity.overriddenNotice);
  });

  it("no outcome -> no error text", () => {
    const { text } = mount({});
    expect(text()).not.toContain(messages.en.Activity.reduceTooMuch);
    expect(text()).not.toContain(messages.en.Accounts.actionFailed);
  });
});
