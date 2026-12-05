import { type BotConfig, type Capability, RUN, SEND } from "@folio/bot";
import {
  approval,
  budget,
  channels,
  conversation,
  memory,
  onDemand,
  ownerEdits,
  quietHours,
  schedule,
  series,
  skills,
  stoppedWatchLine,
  WATCHES_NAMESPACE,
  watch,
  workspace,
} from "@folio/bot/capabilities";
import { Database } from "@folio/db";
import { Effect } from "effect";
import { forUser } from "@/lib/server/runtime";
import { folioChannelPort } from "./channel-port";
import { COMPUTE, compute } from "./compute";
import { folioTools } from "./folio-tools";
import { identity } from "./identity";
import { type McpBook, makeMcpBook, mcpTools } from "./mcp-tools";
import { persona } from "./persona";
import { dismissedPinLine, PINS_NAMESPACE, pins } from "./pins";
import { DEFAULT_TIME_ZONE } from "./readiness";
import { folioSeriesStore } from "./series-store";
import { folioWatchInbox } from "./watch-inbox";
import { folioWatchSource } from "./watch-source";
import { webReading } from "./web";
import { webSearch } from "./web-search";

/** Tokens a day before the assistant paces its own work; past 1.5 times this that work waits for midnight. */
export const ASSISTANT_DAILY_TOKENS = 1_000_000;

/**
 * The tools most questions about a portfolio need, handed to every run whole; the rest are loaded
 * by name when a run needs them. `compute` stays: a figure worked out in the head is a wrong figure.
 */
const EVERYDAY_TOOLS = [
  "get_overview",
  "get_holdings",
  "get_period_change",
  "get_token_price",
  "read_file",
  "write_file",
  "web_search",
  COMPUTE,
];

/** What `notify` says of every other way to reach the owner. */
const ELSEWHERE =
  'To reach the user anywhere else (Telegram, email, a webhook), use send_to_channel with one of the channels listed under "Your channels"; there is no other way and no other person.';

/** Where the owner connects a channel, for a bot that has none yet. */
const CONNECT_HINT =
  "They can connect Telegram, email or a webhook in Folio's Settings, under Channels; when they ask for one, tell them so.";

/**
 * The owner's time zone as last read. A bot's capabilities are fixed when the host creates it, but
 * the zone can change any time, so the zoned ones look it up on every call. Every run is admitted
 * and every delivery decided before anything else reads it, and those two hooks refresh it.
 */
export interface ZoneBook {
  readonly get: (owner: string) => string;
  readonly refresh: (owner: string) => Effect.Effect<void>;
}

export const makeZoneBook = (): ZoneBook => {
  const zones = new Map<string, string>();
  return {
    get: (owner) => zones.get(owner) ?? DEFAULT_TIME_ZONE,
    refresh: (owner) =>
      forUser(
        owner,
        Effect.flatMap(Database, (db) => db.assistant.settings()),
      ).pipe(
        Effect.tap((settings) =>
          Effect.sync(() => zones.set(owner, settings.timeZone ?? DEFAULT_TIME_ZONE)),
        ),
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning("assistant time zone not refreshed").pipe(
            Effect.annotateLogs({ error: error.message }),
          ),
        ),
      ),
  };
};

const zoneRefresh = (book: ZoneBook): Capability => ({
  name: "time-zone",
  admit: (_event, ctx) => Effect.as(book.refresh(ctx.owner), RUN),
  beforeSend: (_message, ctx) => Effect.as(book.refresh(ctx.owner), SEND),
});

type Handle = NonNullable<Capability["handle"]>;

/** A capability built for the owner's current zone, rebuilt only when the zone changes. */
const zoned = (
  book: ZoneBook,
  owner: string,
  make: (timeZone: string) => Capability,
): Capability => {
  const built = new Map<string, Capability>();
  const current = (): Capability => {
    const zone = book.get(owner);
    const known = built.get(zone);
    if (known) return known;
    const fresh = make(zone);
    built.set(zone, fresh);
    return fresh;
  };
  const shape = current();
  return {
    name: shape.name,
    ...(shape.recall && { recall: (ctx) => current().recall?.(ctx) ?? Effect.succeed([]) }),
    ...(shape.tools && { tools: (tools, ctx) => current().tools?.(tools, ctx) ?? tools }),
    ...(shape.admit && {
      admit: (event, ctx) => current().admit?.(event, ctx) ?? Effect.succeed(RUN),
    }),
    ...(shape.beforeSend && {
      beforeSend: (message, ctx) => current().beforeSend?.(message, ctx) ?? Effect.succeed(SEND),
    }),
    ...(shape.afterRun && {
      afterRun: (run, ctx) => current().afterRun?.(run, ctx) ?? Effect.void,
    }),
    ...(shape.handle && {
      handle: Object.fromEntries(
        Object.keys(shape.handle).map((kind): [string, Handle[string]] => [
          kind,
          (events, ctx) =>
            current().handle?.[kind]?.(events, ctx) ?? Effect.succeed({ _tag: "Skip" }),
        ]),
      ),
    }),
  };
};

/**
 * Folio's assistant: who it is, what it can read, then the shipped capabilities in the owner's zone.
 * Approval comes last: it wraps the tools every capability before it added.
 */
const assistantCapabilities = (
  book: ZoneBook,
  servers: McpBook,
  owner: string,
): ReadonlyArray<Capability> => [
  zoneRefresh(book),
  persona(folioChannelPort),
  identity(),
  folioTools(),
  pins(),
  webSearch(),
  webReading(),
  mcpTools(servers, owner),
  memory(),
  skills(),
  zoned(book, owner, (timeZone) => series(folioSeriesStore, { timeZone })),
  zoned(book, owner, (timeZone) => workspace({ timeZone })),
  compute(folioSeriesStore, () => book.get(owner)),
  ownerEdits({
    removedDocs: { [PINS_NAMESPACE]: dismissedPinLine, [WATCHES_NAMESPACE]: stoppedWatchLine },
  }),
  zoned(book, owner, (timeZone) => conversation({ timeZone, elsewhere: ELSEWHERE })),
  channels({ port: folioChannelPort, connectHint: CONNECT_HINT }),
  zoned(book, owner, (timeZone) => schedule({ timeZone, channels: folioChannelPort.list })),
  watch({ source: folioWatchSource, inbox: folioWatchInbox }),
  zoned(book, owner, (timeZone) => quietHours({ timeZone })),
  zoned(book, owner, (timeZone) => budget({ dailyTokens: ASSISTANT_DAILY_TOKENS, timeZone })),
  zoned(book, owner, (timeZone) => approval({ timeZone })),
  onDemand({ keep: EVERYDAY_TOOLS }),
];

export const assistantConfig = (book: ZoneBook, servers: McpBook = makeMcpBook()) => {
  return (owner: string): BotConfig => ({
    owner,
    capabilities: assistantCapabilities(book, servers, owner),
  });
};
