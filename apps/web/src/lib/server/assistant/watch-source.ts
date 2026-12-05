import type { WatchSource } from "@folio/bot/capabilities";
import { Effect } from "effect";
import { itemsOf, jsonOf } from "./watch-items";
import { fetchPage } from "./web";

const FIRST_ERROR_STATUS = 400;

/** A watched source is read like any page: one guarded GET, never a private address. */
export const folioWatchSource: WatchSource = {
  read: (url) =>
    fetchPage(url).pipe(
      Effect.map((page) => {
        if (page.status >= FIRST_ERROR_STATUS) return { failed: `it answered ${page.status}` };
        const items = itemsOf(page.contentType, page.raw);
        if (items === undefined)
          return { failed: `it is ${page.contentType || "not text"}, which cannot be read` };
        const json = jsonOf(page.contentType, page.raw);
        return json === undefined ? { items } : { items, json };
      }),
      Effect.catchTag("bot/ToolError", (error) => Effect.succeed({ failed: error.reason })),
    ),
};
