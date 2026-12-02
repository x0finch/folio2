// Which portfolio a raw `?portfolio=` value selects. "Not in this list" means two different things
// depending on where the list came from: a cached copy (restored from disk, or older than a
// portfolio made moments ago) can't say an id is gone, only the server can.

export type PortfolioSelection =
  | { kind: "show"; id: string }
  /** The cached list lacks the id: ask the server before treating it as gone. */
  | { kind: "confirm" }
  /** The server's list lacks the id: show the default and drop the id from the URL. */
  | { kind: "absent"; defaultId: string };

type Settled = Exclude<PortfolioSelection, { kind: "confirm" }>;

export function decidePortfolioSelection(
  requested: unknown,
  list: { portfolios: readonly { id: string }[]; defaultId: string },
  confirmed: true,
): Settled;
export function decidePortfolioSelection(
  requested: unknown,
  list: { portfolios: readonly { id: string }[]; defaultId: string },
  confirmed: boolean,
): PortfolioSelection;
export function decidePortfolioSelection(
  // Raw `location.search` (empty string, array, number), hence `unknown`.
  requested: unknown,
  list: { portfolios: readonly { id: string }[]; defaultId: string },
  confirmed: boolean,
): PortfolioSelection {
  if (requested === undefined) return { kind: "show", id: list.defaultId };
  // Malformed (empty, repeated, a number) can't name any portfolio: no need to ask.
  if (typeof requested !== "string" || requested === "") {
    return { kind: "absent", defaultId: list.defaultId };
  }
  if (list.portfolios.some((p) => p.id === requested)) return { kind: "show", id: requested };
  return confirmed ? { kind: "absent", defaultId: list.defaultId } : { kind: "confirm" };
}
