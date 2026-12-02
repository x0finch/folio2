import { act, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppShellSkeleton } from "@/components/app-shell";
import { messages } from "@/lib/i18n/messages";
import { RETRY } from "@/lib/queries/constants";
import { Route as AuthedRoute } from "@/routes/_authed";

// The skeleton shell is the only thing the server renders, prerendered once for everyone, so it must hold zero data.
// Rendering with no providers is the assertion — a hook added to the shell throws here.
describe("<AppShellSkeleton>", () => {
  it("renders with no providers and is a skeleton: grey bars + brand row, no numbers", () => {
    const { container } = render(<AppShellSkeleton />);
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
    // Brand row twice (desktop sidebar + mobile top bar), same <Brand> as the real shell.
    expect(container.querySelectorAll("svg[aria-label='folio']").length).toBe(2);
    // Nav labels belong to the real shell; this proves AppShell wasn't rendered inside the skeleton.
    expect(container.textContent).not.toContain("Overview");
  });
});

describe("authed route error shell", () => {
  afterEach(() => vi.useRealTimers());

  it("says the server can't be reached and keeps retrying the route on its own", () => {
    vi.useFakeTimers();
    const Stalled = AuthedRoute.options.errorComponent as ComponentType<{ reset?: () => void }>;
    const reset = vi.fn();
    render(
      <IntlProvider locale="en" messages={messages.en} timeZone="UTC">
        <Stalled reset={reset} />
      </IntlProvider>,
    );

    expect(screen.getByText("Can't reach the server. Retrying…")).toBeTruthy();
    expect(reset).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(RETRY.selfHeal));
    expect(reset).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(RETRY.selfHeal));
    expect(reset).toHaveBeenCalledTimes(2);
  });
});
