import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Pages draw what they have and let slow data arrive late. Getting this wrong raises no error, only
// a blank screen on hard refresh, a skeleton flash on revisit or a layout jump, so these read source.

const ROOT = join(import.meta.dirname, "../src");

function src(rel: string): string {
  return stripComments(readFileSync(join(ROOT, rel), "utf8"));
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("the merged route waits only for which portfolio", () => {
  // Awaiting a page's prefetch brings back the blank screen on hard refresh. The loader may await
  // only the portfolio and the shell's sync-summary inputs: the shell reads those with no boundary
  // of its own, so not waiting would collapse it into the skeleton on a switch to an unseen portfolio.
  it("loader awaits only two things: which portfolio, and the shell's sync-summary inputs", () => {
    const awaits = src("routes/_authed/{-$page}.tsx").match(/await [^\n]*/g) ?? [];
    expect(awaits).toHaveLength(2);
    expect(awaits[0]).toContain("resolvePortfolioSelection(queryClient, deps.portfolio)");
    expect(awaits[1]).toContain("prefetchSyncStatusAtoms(queryClient, selectedId)");
  });

  it("route has no pendingComponent; the cold-start skeleton is the islands', not a second full-page one", () => {
    expect(src("routes/_authed/{-$page}.tsx")).not.toContain("pendingComponent");
  });
});

describe("overview: no skeleton flash on revisit", () => {
  // useSuspenseQuery serves cached data without suspending; isFetching would draw a background
  // refetch as a skeleton.
  it("P&L arrives with the overview; the hero's late fallback is the same content", () => {
    const hero = src("routes/_authed/-home/hero/index.tsx");
    const holdings = src("routes/_authed/-home/holdings/index.tsx");
    expect(hero).not.toContain("isFetching");
    expect(holdings).not.toContain("isFetching");
    expect(hero).not.toContain("portfolioGain24hQuery");
    expect(holdings).not.toContain("portfolioGain24hQuery");
    expect(hero).toMatch(/overview\.gain24h/);
    expect(hero).toMatch(/pending=\{<HeroShell overview=\{data\} loading/);
  });
});

describe("accounts: list first, values later", () => {
  it("no skeleton flash on revisit: late data suspends, nothing falls back to isFetching", () => {
    const page = src("routes/_authed/-accounts/index.tsx");
    expect(page).not.toContain("isFetching");
    expect(page).toMatch(/useAccountHoldingsView\(/);
    expect(page).not.toContain("accountHoldingsQuery");
    expect(page).not.toContain("listAccountHoldings");
    expect(page).not.toContain("accountGain24hQuery");
  });

  // The list is scoped on the server, so the client never holds other portfolios' accounts.
  it("list fetched for the current portfolio and suspends at the outer boundary (no draw-then-fix)", () => {
    const page = src("routes/_authed/-accounts/index.tsx");
    expect(page).toMatch(/useSuspenseQuery\(accountListQuery\(selectedId\)\)/);
    expect(page).not.toContain("portfolioMembershipsQuery");
    expect(page).not.toContain("accountIdsInView");
  });

  it("tags don't block the list: inner suspense point, fallback is still the list", () => {
    const page = src("routes/_authed/-accounts/index.tsx");
    expect(page).toMatch(/useSuspenseQuery\(accountListQuery/);
    expect(page).toMatch(/AccountsListReady[\s\S]*useSuspenseQuery\(tagListQuery/);
    expect(page).toMatch(/pending=\{[\s\S]{0,200}<AccountsListBody/);
    expect(page).toMatch(/allTags = \[\]/);
  });

  // The inner boundary's failure is the same body (with gainFailed); only the list itself failing
  // shows ListFailed.
  it("value failure doesn't show failed-to-load; list stays", () => {
    const page = src("routes/_authed/-accounts/index.tsx");
    expect(page).toMatch(/failed=\{[\s\S]{0,200}<AccountsListBody/);
    expect(page).not.toMatch(/failed=\{<ListFailed[\s\S]{0,200}<AccountsListReady/);
    expect(page).toMatch(/failed=\{<ListFailed \/>\}/);
  });
});

// The tab bar is precomputed in `afterResponse`, so the immediate refetch often returns the old
// bar: `selectTab` on a missing id does nothing, and a retarget shows the old name.
describe("pin writes wait for the tab bar", () => {
  it("each of the three writes (create / delete / updateTarget) waits once", () => {
    expect(src("routes/_authed/-home/tab/pin.tsx").match(/await awaitStrip\(/g) ?? []).toHaveLength(
      3,
    );
  });

  it("the new Tab is selected only after it appears, not right after a refetch", () => {
    const s = src("routes/_authed/-home/tab/pin.tsx");
    const wait = s.indexOf("await awaitStrip", s.indexOf("createTabPin"));
    const select = s.indexOf("selectTab(pin.id)", s.indexOf("createTabPin"));
    expect(wait).toBeGreaterThan(-1);
    expect(select).toBeGreaterThan(wait);
  });
});

describe("settings and insights: slow cards load independently", () => {
  it("settings page shell does not suspend on the three slow queries", () => {
    const page = src("routes/_authed/-settings/index.tsx");
    expect(page).not.toContain("useSuspenseQuery");
    expect(page).not.toContain("providerKeyStatusQuery");
    expect(page).not.toContain("valuationSettingsQuery");
    expect(page).not.toContain("dataStatsQuery");
  });

  it("trend and distribution each have a boundary; no data (including failure) shows a skeleton", () => {
    const page = src("routes/_authed/-insights/index.tsx");
    expect(page.match(/<QueryBoundary/g)).toHaveLength(2);
    expect(page.match(/pending=\{<Skeleton className=\{CHART_FRAME\} \/>\}/g)).toHaveLength(2);
    expect(page.match(/failed=\{<Skeleton className=\{CHART_FRAME\} \/>\}/g)).toHaveLength(2);
    expect(page).toContain("retry: true");
  });

  it("dimension tabs sit outside the pie boundary, clickable even without data", () => {
    const page = src("routes/_authed/-insights/index.tsx");
    expect(page).toMatch(/<Tabs[\s\S]*\{pie\}/);
    expect(page).toMatch(/pie = \([\s\S]*<AllocationReady/);
  });
});
