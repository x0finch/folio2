import { describe, expect, it } from "vitest";
import { decidePortfolioSelection } from "@/lib/core/portfolio-selection";
import { pickSelectedPortfolio, portfolioSwitchSearch } from "@/lib/hooks/use-portfolio";

// The selected Portfolio lives in the URL.

const DEFAULT = "pf-default";
const WATCH = "pf-watch";
const LIST = [{ id: DEFAULT }, { id: WATCH }];

describe("pickSelectedPortfolio", () => {
  it("selects whatever the URL names", () => {
    expect(pickSelectedPortfolio(WATCH, LIST, DEFAULT)).toBe(WATCH);
  });

  it("param absent -> the default one", () => {
    expect(pickSelectedPortfolio(undefined, LIST, DEFAULT)).toBe(DEFAULT);
  });

  // Someone else's id is just an unknown id here (only the user's own are listed): no probe signal.
  it("unknown id (including someone else's) -> quietly falls back to default (stale bookmarks get a view)", () => {
    expect(pickSelectedPortfolio("pf-deleted", LIST, DEFAULT)).toBe(DEFAULT);
  });

  // The route validator rejects these (`.catch(undefined)`), but the `_authed` loader reads the
  // raw parse, so a hand-edited URL can produce them.
  it("malformed (empty / repeated param / number) -> treated as absent", () => {
    expect(pickSelectedPortfolio("", LIST, DEFAULT)).toBe(DEFAULT);
    expect(pickSelectedPortfolio([WATCH, DEFAULT], LIST, DEFAULT)).toBe(DEFAULT);
    expect(pickSelectedPortfolio(123, LIST, DEFAULT)).toBe(DEFAULT);
    expect(pickSelectedPortfolio(null, LIST, DEFAULT)).toBe(DEFAULT);
  });
});

describe("portfolioSwitchSearch", () => {
  it("non-default portfolio is written to the URL", () => {
    expect(portfolioSwitchSearch(WATCH, DEFAULT)).toEqual({ portfolio: WATCH });
  });

  it("default portfolio is not written (value undefined, key still present)", () => {
    const next = portfolioSwitchSearch(DEFAULT, DEFAULT);
    expect(next.portfolio).toBeUndefined();
    // The key must be present: `retainSearchParams` only restores old values for absent keys.
    expect("portfolio" in next).toBe(true);
  });
});

// A cached list (restored from disk, or older than a portfolio made moments ago) can't say an id is
// gone: falling back on it showed the default portfolio and dropped the id from the URL on reload.
describe("decidePortfolioSelection", () => {
  const BOTH = { portfolios: LIST, defaultId: DEFAULT };
  const ONLY_DEFAULT = { portfolios: [{ id: DEFAULT }], defaultId: DEFAULT };
  const EMPTY = { portfolios: [], defaultId: DEFAULT };
  it.each([
    ["id in a cached list", WATCH, BOTH, false, { kind: "show", id: WATCH }],
    ["id in a confirmed list", WATCH, BOTH, true, { kind: "show", id: WATCH }],
    [
      "id absent from a cached list -> ask, never fall back",
      WATCH,
      ONLY_DEFAULT,
      false,
      { kind: "confirm" },
    ],
    ["id absent from an empty cached list -> ask", WATCH, EMPTY, false, { kind: "confirm" }],
    [
      "id absent from a confirmed list -> default, drop the id",
      "pf-deleted",
      ONLY_DEFAULT,
      true,
      { kind: "absent", defaultId: DEFAULT },
    ],
    [
      "id absent from an empty confirmed list -> default, drop the id",
      WATCH,
      EMPTY,
      true,
      { kind: "absent", defaultId: DEFAULT },
    ],
    [
      "no id -> the default, nothing to drop",
      undefined,
      ONLY_DEFAULT,
      false,
      { kind: "show", id: DEFAULT },
    ],
    [
      "empty id -> malformed, dropped without asking",
      "",
      BOTH,
      false,
      { kind: "absent", defaultId: DEFAULT },
    ],
    [
      "repeated param -> malformed, dropped without asking",
      [WATCH, DEFAULT],
      BOTH,
      false,
      { kind: "absent", defaultId: DEFAULT },
    ],
    [
      "number -> malformed, dropped without asking",
      123,
      BOTH,
      false,
      { kind: "absent", defaultId: DEFAULT },
    ],
  ] as const)("%s", (_, requested, list, confirmed, expected) => {
    expect(decidePortfolioSelection(requested, list, confirmed)).toEqual(expected);
  });
});
