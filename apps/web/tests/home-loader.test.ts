import { describe, expect, it } from "vitest";
import { prefetchBody, readSrc, stripComments } from "./helpers/prefetch-source";

// The braces in the file name are real (optional path param `{-$page}`), not a template placeholder.
const ROUTE = "routes/_authed/{-$page}.tsx";

// The home loader awaits only the default portfolio id (prefetch keys must match); everything else is fired
// and not awaited. What to fetch lives in prefetchOverview; what to await stays in the merged route's loader.

describe("home loader no longer waits on slow queries", () => {
  it("fires the atomic snapshot and trend without awaiting them", () => {
    const src = prefetchBody("prefetchOverview");
    expect(src).toContain("accountHoldingsSnapshotQueries(");
    expect(src).toContain("portfolioHistoryQuery(");
    expect(src).not.toMatch(/await Promise\.all\([\s\S]*accountHoldingsSnapshotQueries/);
    expect(src).not.toMatch(/await queryClient\.ensureQueryData\(portfolioHistoryQuery/);
    expect(src).not.toContain("portfolioOverviewQuery");
    expect(src).not.toContain("getPortfolioSnapshotData");
  });

  it("fires tabPins and tags without awaiting", () => {
    const src = prefetchBody("prefetchOverview");
    expect(src).toContain("portfolioTabPinsQuery(");
    expect(src).toContain("tagListQuery(");
    expect(src).not.toMatch(/await queryClient\.ensureQueryData\(portfolioTabPinsQuery/);
    expect(src).not.toMatch(/await queryClient\.ensureQueryData\(tagListQuery/);
  });
});

describe("merged route waits only for which portfolio", () => {
  // Awaiting a page's prefetch brings back the blank screen on hard refresh, with no runtime error.
  // The loader may await only the portfolio and the shell's sync-summary inputs: the shell reads those via
  // useSuspenseQueries with no boundary of its own, so not waiting would collapse it into the skeleton on a
  // switch to an unseen portfolio. Cold load isn't slower — `_authed` awaits the same keys (deduped).
  it("loader awaits only two things: portfolioListQuery and the shell's sync-summary inputs", () => {
    const route = stripComments(readSrc(ROUTE));
    const awaits = route.match(/await [^\n]*/g) ?? [];
    expect(awaits).toHaveLength(2);
    expect(awaits[0]).toContain("portfolioListQuery()");
    expect(awaits[1]).toContain("prefetchSyncStatusAtoms(queryClient, selectedId)");
  });
});

// The accounts loader must fire the holdings query without awaiting it: awaiting brings back the
// blank screen on hard refresh, with no runtime error. The loader body lives in prefetchAccounts.
describe("accounts loader no longer waits on slow queries", () => {
  it("fires the atomic holdings resource without awaiting", () => {
    const src = prefetchBody("prefetchAccounts");
    expect(src).toContain("accountHoldingsSnapshotQueries(");
    expect(src).toContain("tokenEnrichmentQuery(");
    expect(src).not.toMatch(/await Promise\.all\([\s\S]*accountHoldingsSnapshotQueries/);
    expect(src).not.toMatch(/await queryClient\.ensureQueryData\(accountHoldingsSnapshotQueries/);
  });

  it("fires tags without awaiting — tags don't block the list", () => {
    const src = prefetchBody("prefetchAccounts");
    expect(src).toContain("tagListQuery(");
    expect(src).toContain("accountTagLinksQuery(");
    expect(src).not.toMatch(/await queryClient\.ensureQueryData\(tagListQuery/);
    expect(src).not.toMatch(/await queryClient\.ensureQueryData\(accountTagLinksQuery/);
  });
});

describe("settings page loader no longer waits for slow queries", () => {
  it("fires the three settings queries without awaiting them", () => {
    const route = prefetchBody("prefetchSettings");
    expect(route).toContain("providerKeyStatusQuery(");
    expect(route).toContain("valuationSettingsQuery(");
    expect(route).toContain("dataStatsQuery(");
    expect(route).not.toMatch(/await Promise\.all/);
    expect(route).not.toMatch(/await queryClient\.ensureQueryData/);
  });
});

describe("settings slow cards load independently", () => {
  it("page shell does not suspend on the three queries", () => {
    const page = stripComments(readSrc("routes/_authed/-settings/index.tsx"));
    expect(page).not.toContain("useSuspenseQuery");
    expect(page).not.toContain("providerKeyStatusQuery");
    expect(page).not.toContain("valuationSettingsQuery");
    expect(page).not.toContain("dataStatsQuery");
  });

  it("provider key and valuation keep retrying on failure; no data shows a skeleton", () => {
    const keys = stripComments(readSrc("routes/_authed/-settings/provider-keys-card.tsx"));
    const val = stripComments(readSrc("routes/_authed/-settings/valuation-card.tsx"));
    expect(keys).toContain("retry: true");
    expect(val).toContain("retry: true");
    expect(keys).toContain("status == null");
    expect(val).toContain("mode == null");
  });

  it("data card skips the merge confirmation only when the library is confirmed empty", () => {
    const data = stripComments(readSrc("routes/_authed/-settings/data-card.tsx"));
    expect(data).toContain("statsQuery.data?.hasData === false");
  });
});

describe("insights loader no longer waits for slow queries", () => {
  it("fires the atomic snapshot and history without awaiting", () => {
    const route = prefetchBody("prefetchInsights");
    expect(route).toContain("accountHoldingsSnapshotQueries(");
    expect(route).toContain("portfolioHistoryQuery(");
    expect(route).not.toMatch(/await Promise\.all\([\s\S]*accountHoldingsSnapshotQueries/);
    expect(route).not.toMatch(/await queryClient\.ensureQueryData\(portfolioHistoryQuery/);
  });
});

describe("the two insights charts load independently", () => {
  it("trend and distribution each have a boundary; no data (including failure) shows a skeleton", () => {
    const page = stripComments(readSrc("routes/_authed/-insights/index.tsx"));
    expect(page.match(/<QueryBoundary/g)).toHaveLength(2);
    expect(page.match(/pending=\{<Skeleton className=\{CHART_FRAME\} \/>\}/g)).toHaveLength(2);
    expect(page.match(/failed=\{<Skeleton className=\{CHART_FRAME\} \/>\}/g)).toHaveLength(2);
    expect(page).toContain("retry: true");
  });

  it("dimension tabs sit outside the pie boundary, clickable even without data", () => {
    const page = stripComments(readSrc("routes/_authed/-insights/index.tsx"));
    expect(page).toMatch(/<Tabs[\s\S]*\{pie\}/);
    expect(page).toMatch(/pie = \([\s\S]*<AllocationReady/);
  });

  it("both charts read holdings and the curve's last point from the atomic overview, merged", () => {
    const page = stripComments(readSrc("routes/_authed/-insights/index.tsx"));
    expect(page).toMatch(/usePortfolioOverview\(/);
    expect(page).not.toContain("portfolioOverviewQuery");
    expect(page).not.toContain("getPortfolioSnapshotData");
  });
});
