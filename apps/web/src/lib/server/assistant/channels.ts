import { MESSAGE } from "@folio/bot";
import { redactSecrets } from "@folio/bot/capabilities";
import { type AssistantChannelRow, Database, InvalidInput } from "@folio/db";
import { Clock, Effect, Option, Redacted } from "effect";
import { z } from "zod";
import { config } from "@/lib/server/platform/config";
import { wakeCurrentAssistant } from "@/lib/server/runtime";
import { serverFn } from "@/lib/server/server-fn";
import {
  CHANNEL_KINDS,
  type ChannelKind,
  deliver,
  isLinked,
  openSecret,
  receives,
  sealSecret,
} from "./channel-port";
import {
  deleteTelegramWebhook,
  emailConfigured,
  sendEmail,
  sendTelegram,
  setTelegramWebhook,
  telegramBot,
  telegramUpdates,
  webhookUrlProblem,
} from "./channel-senders";
import type { LetterPayload } from "./conversation-view";
import { lastCharsOf } from "./model-keys";
import { asHandlerFailure, readAssistant, readyAssistant } from "./state";

// The owner's channels: connecting each (proving the destination is theirs), testing, choosing the
// default, disconnecting; and the owner's words arriving from Telegram. Secrets are sealed before
// they are stored and leave the server only as their last four characters.

/** How long a linking code works. */
const LINK_CODE_TTL_MS = 30 * 60_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_CHARS = 8;
const HOOK_SECRET_BYTES = 32;
/** As long as a letter from the send box. */
const INBOUND_MAX_CHARS = 8_000;
const TEST_TEXT_MAX_CHARS = 500;
const SECRET_MIN_CHARS = 8;
const SECRET_MAX_CHARS = 256;
const URL_MAX_CHARS = 2_000;
const TELEGRAM_HOOK_PATH = "/api/assistant-telegram";
/** Telegram's own name for the header that carries a webhook's secret. */
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";

const randomCode = (): string =>
  [...crypto.getRandomValues(new Uint8Array(CODE_CHARS))]
    .map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length])
    .join("");

export const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

export const sha256Hex = (text: string): Effect.Effect<string> =>
  Effect.promise(async () =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(""),
  );

const normalCode = (text: string): string => text.trim().toUpperCase();

const hookUrlOf = (hookId: string): string | undefined => {
  const base = config("PUBLIC_URL");
  return base === undefined ? undefined : new URL(`${TELEGRAM_HOOK_PATH}/${hookId}`, base).href;
};

const channelRow = (kind: ChannelKind) =>
  Effect.map(
    Effect.flatMap(Database, (db) => db.assistant.channels()),
    (rows) => rows.find((row) => row.kind === kind),
  );

/** A webhook's address as the owner's screen shows it: its host, since its path may hold a token. */
const hostOf = (url: string | null): string | null =>
  url === null ? null : (URL.parse(url)?.host ?? null);

/** One channel as the owner's screen shows it: its state, never a secret, a hash or a code. */
const channelView = (
  kind: ChannelKind,
  row: AssistantChannelRow | undefined,
  last: { readonly at: number; readonly status: string; readonly reason: string | null } | null,
) => ({
  kind,
  state: row === undefined ? "off" : isLinked(row) ? "linked" : "waiting",
  isDefault: row?.isDefault ?? false,
  /** The Telegram bot's username, the proven address, or the webhook's host. */
  shown:
    row === undefined
      ? null
      : kind === "telegram"
        ? row.label
        : kind === "webhook"
          ? hostOf(row.target)
          : row.target,
  secretLast4: row?.secretLast4 ?? null,
  receives: row !== undefined && receives(row),
  linkExpiresAt: row !== undefined && !isLinked(row) ? row.linkExpiresAt : null,
  last,
});

export const handleGetChannels = serverFn("getChannels")(function* () {
  const store = (yield* Database).assistant;
  const [rows, messages] = yield* Effect.all([store.channels(), store.messages()]);
  const lastTo = (kind: string) => {
    const message = messages.findLast(
      (candidate) => candidate.to === kind && candidate.status !== "pending",
    );
    return message === undefined
      ? null
      : {
          at: message.sentAt ?? message.createdAt,
          status: message.status,
          reason: message.status === "sent" ? null : (message.reason ?? null),
        };
  };
  return {
    emailAvailable: emailConfigured(),
    inboundAvailable: config("PUBLIC_URL") !== undefined,
    channels: CHANNEL_KINDS.map((kind) =>
      channelView(
        kind,
        rows.find((row) => row.kind === kind),
        lastTo(kind),
      ),
    ),
  };
});

/** A new code for a channel waiting to be proven; the plain code goes back to the owner once. */
const newLink = Effect.gen(function* () {
  const code = randomCode();
  const now = yield* Clock.currentTimeMillis;
  return {
    code,
    fields: {
      linkCodeHash: yield* sha256Hex(code),
      linkExpiresAt: now + LINK_CODE_TTL_MS,
      linkedAt: null,
    },
  };
});

// --- Telegram ------------------------------------------------------------------------------------

export const ConnectTelegramInput = z.object({
  // `<bot id>:<secret>`, as BotFather hands it out.
  token: z
    .string()
    .trim()
    .regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, "not a Telegram bot token"),
});

const unregister = (row: AssistantChannelRow | undefined) =>
  Effect.gen(function* () {
    if (row?.kind !== "telegram" || row.hookId === null) return;
    const token = yield* openSecret(row.sealedSecret);
    if (Option.isSome(token)) yield* deleteTelegramWebhook(token.value);
  });

/**
 * Checks the token with Telegram, seals it, points Telegram's webhook here (when this server has a
 * public address) and hands back a code: the first chat that sends it becomes the owner's chat.
 */
export const handleConnectTelegram = serverFn("connectTelegram")(function* (
  data: z.infer<typeof ConnectTelegramInput>,
) {
  const token = Redacted.make(data.token);
  const bot = yield* telegramBot(token);
  if (!bot.ok) return { saved: false as const, detail: bot.detail };
  yield* unregister(yield* channelRow("telegram"));
  const hookId = crypto.randomUUID();
  const hookUrl = hookUrlOf(hookId);
  const hookSecret = randomHex(HOOK_SECRET_BYTES);
  if (hookUrl !== undefined) {
    const registered = yield* setTelegramWebhook(token, hookUrl, hookSecret);
    if (registered.result !== "delivered")
      return { saved: false as const, detail: registered.reason };
  }
  const { code, fields } = yield* newLink;
  yield* (yield* Database).assistant.putChannel({
    kind: "telegram",
    target: null,
    label: bot.username,
    sealedSecret: yield* sealSecret(data.token),
    secretLast4: lastCharsOf(data.token),
    hookId: hookUrl === undefined ? null : hookId,
    hookSecretHash: hookUrl === undefined ? null : yield* sha256Hex(hookSecret),
    ...fields,
  });
  return {
    saved: true as const,
    bot: bot.username,
    code,
    expiresAt: fields.linkExpiresAt,
    inbound: hookUrl !== undefined,
  };
}, asHandlerFailure);

/** A fresh code for the saved bot, when the last one ran out. */
export const handleNewTelegramCode = serverFn("newTelegramCode")(function* () {
  const row = yield* channelRow("telegram");
  if (row === undefined)
    return yield* new InvalidInput({ what: "telegram", why: "save the bot token first" });
  const { code, fields } = yield* newLink;
  yield* (yield* Database).assistant.putChannel({ kind: "telegram", target: null, ...fields });
  return { code, bot: row.label, expiresAt: fields.linkExpiresAt };
});

const TelegramUpdate = z.object({
  update_id: z.number().int(),
  message: z
    .object({
      chat: z.object({ id: z.number().int() }),
      text: z.string().optional(),
    })
    .optional(),
});

const LINKED_TEXT =
  "This chat is now linked to your Folio assistant. Write here and it answers here.";

type TakenUpdate = "linked" | "received" | "ignored";

/**
 * One update from the owner's bot. While the channel waits, the first chat that sends the code is
 * linked; once linked, only that chat is heard. What it says becomes the owner's letter, deduplicated
 * by the update's id, with any secret cut out before it is stored.
 */
const takeTelegramUpdate = (row: AssistantChannelRow, raw: unknown) =>
  Effect.gen(function* () {
    const parsed = TelegramUpdate.safeParse(raw);
    const message = parsed.success ? parsed.data.message : undefined;
    if (!parsed.success || message?.text === undefined) return "ignored" satisfies TakenUpdate;
    const chat = String(message.chat.id);
    const text = message.text;
    const now = yield* Clock.currentTimeMillis;
    if (!isLinked(row)) {
      const waiting =
        row.linkCodeHash !== null && row.linkExpiresAt !== null && now <= row.linkExpiresAt;
      const words = text.toUpperCase().split(/[^A-Z0-9]+/);
      const hashes = yield* Effect.forEach(words, sha256Hex);
      if (!waiting || !hashes.includes(row.linkCodeHash ?? "")) return "ignored";
      yield* (yield* Database).assistant.putChannel({
        kind: "telegram",
        target: chat,
        linkedAt: now,
        linkCodeHash: null,
        linkExpiresAt: null,
      });
      const token = yield* openSecret(row.sealedSecret);
      if (Option.isSome(token)) yield* sendTelegram(token.value, chat, [LINKED_TEXT]);
      return "linked";
    }
    if (chat !== row.target) return "ignored";
    const { readiness } = yield* readAssistant;
    if (readiness.state !== "ready") return "ignored";
    const bot = yield* readyAssistant;
    const cleaned = redactSecrets(text.slice(0, INBOUND_MAX_CHARS));
    yield* (yield* Database).assistant.erasePrivate();
    yield* bot.receive({
      id: `telegram:${row.hookId ?? "poll"}:${parsed.data.update_id}`,
      provenance: "owner",
      kind: MESSAGE,
      text: cleaned.text,
      source: "telegram",
      ...(cleaned.removed > 0 && {
        payload: { secretsRemoved: cleaned.removed } satisfies LetterPayload,
      }),
    });
    yield* wakeCurrentAssistant;
    return "received";
  });

/** An update Telegram posted to this channel's webhook, its secret header already checked. */
export const handleTelegramUpdate = (raw: unknown) =>
  Effect.gen(function* () {
    const row = yield* channelRow("telegram");
    if (row === undefined) return "ignored" satisfies TakenUpdate;
    return yield* takeTelegramUpdate(row, raw);
  }).pipe(asHandlerFailure);

/**
 * With no public address Telegram cannot call here, so while the channel waits the page asks:
 * this reads the bot's waiting updates for the code.
 */
export const handleCheckTelegramLink = serverFn("checkTelegramLink")(function* () {
  const row = yield* channelRow("telegram");
  if (row === undefined) return { state: "off" as const };
  if (isLinked(row)) return { state: "linked" as const };
  if (row.hookId === null) {
    const token = yield* openSecret(row.sealedSecret);
    if (Option.isSome(token)) {
      const updates = yield* telegramUpdates(token.value);
      let linked = false;
      for (const update of updates)
        if ((yield* takeTelegramUpdate(row, update)) === "linked") linked = true;
      const lastId = TelegramUpdate.safeParse(updates.at(-1));
      if (lastId.success) yield* telegramUpdates(token.value, lastId.data.update_id + 1);
      if (linked) return { state: "linked" as const };
    }
  }
  return { state: "waiting" as const };
}, asHandlerFailure);

// --- Email ---------------------------------------------------------------------------------------

const CODE_MAIL = (code: string) =>
  `Your code to let your Folio assistant email you: ${code}\n\nType it in Folio's Settings, under Channels. It works for ${LINK_CODE_TTL_MS / 60_000} minutes. If you did not ask for it, ignore this email.`;

/** Sends a code to the account's own address; typing it back proves the address is the owner's. */
export const handleConnectEmail = serverFn("connectEmail")(function* () {
  if (!emailConfigured())
    return yield* new InvalidInput({ what: "email", why: "not set up on this server" });
  const store = (yield* Database).assistant;
  const address = yield* store.accountEmail();
  if (address === undefined)
    return yield* new InvalidInput({ what: "email", why: "the account has no address" });
  const { code, fields } = yield* newLink;
  const sent = yield* sendEmail({
    idempotencyKey: crypto.randomUUID(),
    to: address,
    subject: "Your Folio assistant code",
    text: CODE_MAIL(code),
    html: `<p>Your code to let your Folio assistant email you: <strong>${code}</strong></p>`,
  });
  if (sent.result !== "delivered") return { sent: false as const, detail: sent.reason };
  yield* store.putChannel({ kind: "email", target: address, ...fields });
  return { sent: true as const, address, expiresAt: fields.linkExpiresAt };
});

export const ConfirmEmailInput = z.object({ code: z.string().trim().min(1).max(32) });

export const handleConfirmEmail = serverFn("confirmEmail")(function* (
  data: z.infer<typeof ConfirmEmailInput>,
) {
  const store = (yield* Database).assistant;
  const row = yield* channelRow("email");
  const now = yield* Clock.currentTimeMillis;
  if (row === undefined || isLinked(row) || row.linkCodeHash === null)
    return { linked: false as const, why: "nothing-waiting" as const };
  if (row.linkExpiresAt === null || now > row.linkExpiresAt)
    return { linked: false as const, why: "expired" as const };
  if ((yield* sha256Hex(normalCode(data.code))) !== row.linkCodeHash)
    return { linked: false as const, why: "wrong-code" as const };
  const address = yield* store.accountEmail();
  if (address === undefined || address.toLowerCase() !== (row.target ?? "").toLowerCase())
    return { linked: false as const, why: "address-changed" as const };
  yield* store.putChannel({
    kind: "email",
    linkedAt: now,
    linkCodeHash: null,
    linkExpiresAt: null,
  });
  return { linked: true as const };
});

// --- Webhook -------------------------------------------------------------------------------------

export const ConnectWebhookInput = z.object({
  url: z.string().trim().min(1).max(URL_MAX_CHARS),
  secret: z.string().trim().min(SECRET_MIN_CHARS).max(SECRET_MAX_CHARS).optional(),
});

/** The owner typed the address themselves, so it is theirs; a private one is refused here and at every send. */
export const handleConnectWebhook = serverFn("connectWebhook")(function* (
  data: z.infer<typeof ConnectWebhookInput>,
) {
  const problem = webhookUrlProblem(data.url);
  if (problem !== undefined) return yield* new InvalidInput({ what: "url", why: problem });
  const now = yield* Clock.currentTimeMillis;
  yield* (yield* Database).assistant.putChannel({
    kind: "webhook",
    target: data.url,
    sealedSecret: data.secret === undefined ? null : yield* sealSecret(data.secret),
    secretLast4: data.secret === undefined ? null : lastCharsOf(data.secret),
    linkedAt: now,
  });
  return { connected: true };
});

// --- Every channel -------------------------------------------------------------------------------

export const ChannelKindInput = z.object({ kind: z.enum(CHANNEL_KINDS) });

export const TestChannelInput = ChannelKindInput.extend({
  text: z.string().trim().min(1).max(TEST_TEXT_MAX_CHARS),
});

/** Sends the owner's own words through the channel now, outside any run, and says how it went. */
export const handleTestChannel = serverFn("testChannel")(function* (
  data: z.infer<typeof TestChannelInput>,
) {
  const report = yield* deliver(data.kind, data.text, crypto.randomUUID());
  return report.result === "delivered"
    ? { ok: true as const, detail: null }
    : { ok: false as const, detail: report.reason };
});

export const handleSetDefaultChannel = serverFn("setDefaultChannel")(function* (
  data: z.infer<typeof ChannelKindInput>,
) {
  const set = yield* (yield* Database).assistant.setDefaultChannel(data.kind);
  if (!set) return yield* new InvalidInput({ what: data.kind, why: "not connected" });
  return { kind: data.kind };
});

/** Forgets the channel and its secret; Telegram is told to stop calling here first. */
export const handleDisconnectChannel = serverFn("disconnectChannel")(function* (
  data: z.infer<typeof ChannelKindInput>,
) {
  yield* unregister(yield* channelRow(data.kind));
  yield* (yield* Database).assistant.removeChannel(data.kind);
  return { kind: data.kind };
});

/** Before a reset forgets every channel: Telegram stops calling a hook that is about to vanish. */
export const unregisterChannels = Effect.flatMap(channelRow("telegram"), unregister);

/** What the export lists of the channels: kinds and states, never a secret, a hash or a code. */
export const exportedChannels = Effect.map(
  Effect.flatMap(Database, (db) => db.assistant.channels()),
  (rows) =>
    rows.map((row) => ({
      kind: row.kind,
      linked: isLinked(row),
      isDefault: row.isDefault,
      label: row.label,
      target: row.kind === "webhook" ? hostOf(row.target) : row.target,
      receives: receives(row),
      createdAt: row.createdAt,
      linkedAt: row.linkedAt,
    })),
);
