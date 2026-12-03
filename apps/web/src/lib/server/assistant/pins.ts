import { type BotDoc, type Capability, ToolError } from "@folio/bot";
import { MAX_REMOVALS_KEPT, OWNER_EDITS_NAMESPACE, REMOVALS_KEY } from "@folio/bot/capabilities";
import { Database } from "@folio/db";
import { Clock, Effect, Schema } from "effect";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";

// A line the assistant leaves on the owner's board: one on the overview, one beside a holding. It is
// words the assistant chose, never a figure: the screen beside it already shows the numbers, and a
// figure it computed would go stale there unnoticed.

export const PINS_NAMESPACE = "pins";
export const OVERVIEW_PIN = "overview";
const HOLDING_PREFIX = "holding:";
const PIN_MAX_CHARS = 140;
const WHY_MAX_CHARS = 300;
const SYMBOL_MAX_CHARS = 20;
/** A pin that names no end lasts this long, so a forgotten one does not stay for good. */
const PIN_DEFAULT_DAYS = 7;
const PIN_MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export const PIN = "pin";
export const UNPIN = "unpin";
const PINS_SECTION_TITLE = "Your pins";

interface PinBody {
  readonly text: string;
  readonly why: string;
  readonly until: number;
  readonly at: number;
  /** A holding's symbol, as the assistant named it, for the owner's pin list. */
  readonly symbol: string | null;
}

export interface PinView {
  readonly key: string;
  readonly place: "overview" | "holding";
  /** The holding's token (`tokens.id`), for a holding's pin. */
  readonly tokenId: string | null;
  readonly text: string;
  readonly why: string;
  readonly until: number;
  readonly at: number;
  readonly symbol: string | null;
}

const keyOf = (place: "overview" | "holding", tokenId: string | undefined): string =>
  place === "overview" ? OVERVIEW_PIN : `${HOLDING_PREFIX}${tokenId ?? ""}`;

const parseBody = (body: string): PinBody | undefined => {
  try {
    const parsed = JSON.parse(body) as Partial<PinBody>;
    return typeof parsed.text === "string" && typeof parsed.until === "number"
      ? {
          text: parsed.text,
          why: typeof parsed.why === "string" ? parsed.why : "",
          until: parsed.until,
          at: typeof parsed.at === "number" ? parsed.at : 0,
          symbol: typeof parsed.symbol === "string" ? parsed.symbol : null,
        }
      : undefined;
  } catch {
    return undefined;
  }
};

/** The pins still up at `now`, the overview's first. */
const pinsOf = (docs: ReadonlyArray<Pick<BotDoc, "key" | "body">>, now: number): PinView[] =>
  docs
    .flatMap((doc): PinView[] => {
      const body = parseBody(doc.body);
      if (body === undefined || body.until <= now) return [];
      const holding = doc.key.startsWith(HOLDING_PREFIX);
      if (!holding && doc.key !== OVERVIEW_PIN) return [];
      return [
        {
          key: doc.key,
          place: holding ? "holding" : "overview",
          tokenId: holding ? doc.key.slice(HOLDING_PREFIX.length) : null,
          ...body,
        },
      ];
    })
    .toSorted((a, b) => (a.place === b.place ? b.at - a.at : a.place === "overview" ? -1 : 1));

const placeOf = (key: string, symbol: string | null): string =>
  key.startsWith(HOLDING_PREFIX)
    ? `beside ${symbol ?? "a holding"} (token_id ${key.slice(HOLDING_PREFIX.length)})`
    : "on the Overview";

/** What the next run reads of a pin its owner took down. */
export const dismissedPinLine = (body: string, key: string): string => {
  const pin = parseBody(body);
  const what = pin === undefined ? "" : `: "${pin.text}"`;
  return `took down your pin ${placeOf(key, pin?.symbol ?? null)}${what}. Do not pin it again unless they ask.`;
};

const PinArgs = Schema.Struct({
  place: Schema.Literals(["overview", "holding"]),
  token_id: Schema.optional(Schema.String),
  symbol: Schema.optional(Schema.String),
  text: Schema.String,
  why: Schema.String,
  days: Schema.optional(Schema.Number),
});
const UnpinArgs = Schema.Struct({
  place: Schema.Literals(["overview", "holding"]),
  token_id: Schema.optional(Schema.String),
});

const fail = (reason: string) => Effect.fail(new ToolError({ reason }));

const PLACE_PARAMETER = {
  type: "string",
  enum: ["overview", "holding"],
  description:
    'Where: "overview" is the top of your owner\'s home screen; "holding" is beside one holding in their list.',
} as const;
const TOKEN_PARAMETER = {
  type: "string",
  description: "For a holding: its token_id as get_holdings returns it.",
} as const;

export const pins = (): Capability => ({
  name: "pins",
  recall: (ctx) =>
    Effect.map(ctx.docs(PINS_NAMESPACE), (docs) => {
      const up = pinsOf(docs, ctx.now);
      if (up.length === 0) return [];
      const lines = up.map(
        (pin) =>
          `- ${placeOf(pin.key, pin.symbol)}: "${pin.text}" (until ${new Date(pin.until).toISOString()}; why: ${pin.why})`,
      );
      return [{ title: PINS_SECTION_TITLE, body: lines.join("\n") }];
    }),
  // What these write stays on the owner's screen, and a private run leaves nothing behind.
  tools: (tools, ctx) =>
    ctx.trigger.private
      ? tools
      : [
          ...tools,
          {
            name: PIN,
            description: `Leaves one short line on your owner's board, where they look anyway: at the top of their home screen, or beside one holding. It stays until the end you set (default ${PIN_DEFAULT_DAYS} days, at most ${PIN_MAX_DAYS}), until you replace it (one pin per place) or unpin it, or until your owner dismisses it. Use it for something they should keep in view between conversations; say anything longer in a message. The line is words only, with no digit at all (a figure, a percentage, a date or a count is refused): the screen beside it already shows the numbers, and a number you put there goes stale. At most ${PIN_MAX_CHARS} characters, one line. "why" is for your later self and your owner's pin list. Returns the pin.`,
            parameters: {
              type: "object",
              properties: {
                place: PLACE_PARAMETER,
                token_id: TOKEN_PARAMETER,
                symbol: {
                  type: "string",
                  description:
                    "For a holding: its symbol as get_holdings returns it, so your owner's pin list can name it.",
                },
                text: { type: "string", description: "The line your owner reads." },
                why: { type: "string", description: "Why you pinned it, in one sentence." },
                days: { type: "number", description: "How many days it stays up." },
              },
              required: ["place", "text", "why"],
              additionalProperties: false,
            },
            execute: (args) =>
              Effect.gen(function* () {
                const decoded = yield* Schema.decodeUnknownEffect(PinArgs)(args ?? {}).pipe(
                  Effect.mapError(
                    (issue) => new ToolError({ reason: `invalid arguments: ${issue.message}` }),
                  ),
                );
                const text = decoded.text.trim();
                if (decoded.place === "holding" && !decoded.token_id)
                  return yield* fail("a holding's pin needs its token_id from get_holdings");
                if (text === "" || text.length > PIN_MAX_CHARS || /[\r\n]/.test(text))
                  return yield* fail(
                    `the line must be one line of 1 to ${PIN_MAX_CHARS} characters`,
                  );
                if (/\d/.test(text))
                  return yield* fail(
                    "a pin carries words, not figures: say it without numbers, or send the figure in a message",
                  );
                const days = decoded.days ?? PIN_DEFAULT_DAYS;
                if (!(days > 0 && days <= PIN_MAX_DAYS))
                  return yield* fail(`days must be more than 0 and at most ${PIN_MAX_DAYS}`);
                const now = yield* Clock.currentTimeMillis;
                const body: PinBody = {
                  text,
                  why: decoded.why.trim().slice(0, WHY_MAX_CHARS),
                  until: now + Math.round(days * DAY_MS),
                  at: now,
                  symbol:
                    decoded.place === "holding" && decoded.symbol
                      ? decoded.symbol.trim().slice(0, SYMBOL_MAX_CHARS)
                      : null,
                };
                const key = keyOf(decoded.place, decoded.token_id);
                yield* ctx.draft.putDoc(PINS_NAMESPACE, key, JSON.stringify(body));
                return {
                  pinned: decoded.place,
                  token_id: decoded.token_id ?? null,
                  text,
                  until: new Date(body.until).toISOString(),
                };
              }),
          },
          {
            name: UNPIN,
            description:
              "Takes down your pin from a place, when it no longer holds. Returns whether there was one.",
            parameters: {
              type: "object",
              properties: { place: PLACE_PARAMETER, token_id: TOKEN_PARAMETER },
              required: ["place"],
              additionalProperties: false,
            },
            execute: (args) =>
              Effect.gen(function* () {
                const decoded = yield* Schema.decodeUnknownEffect(UnpinArgs)(args ?? {}).pipe(
                  Effect.mapError(
                    (issue) => new ToolError({ reason: `invalid arguments: ${issue.message}` }),
                  ),
                );
                const key = keyOf(decoded.place, decoded.token_id);
                const existing = yield* ctx.doc(PINS_NAMESPACE, key);
                if (existing !== undefined) ctx.draft.deleteDoc(PINS_NAMESPACE, key);
                return { removed: existing !== undefined };
              }),
          },
        ],
});

/** The owner's board: the pins still up. Reading never wakes the assistant. */
export const handleGetPins = serverFn("getPins")(function* () {
  const docs = yield* (yield* Database).assistant.docs(PINS_NAMESPACE);
  return pinsOf(docs, yield* Clock.currentTimeMillis);
});

export const DismissPinInput = z.object({ key: z.string().min(1).max(200) });

/** The owner takes a pin down; the next run is told, so it does not put the same line back. */
export const handleDismissPin = serverFn("dismissPin")(function* (
  data: z.infer<typeof DismissPinInput>,
) {
  yield* (yield* Database).assistant.putOwnDoc(PINS_NAMESPACE, data.key, "", {
    namespace: OWNER_EDITS_NAMESPACE,
    key: REMOVALS_KEY,
    keep: MAX_REMOVALS_KEPT,
  });
  return { dismissed: data.key };
});
