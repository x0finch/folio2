import type { SendReport } from "@folio/bot";
import type { Channel, ChannelPort } from "@folio/bot/capabilities";
import { decrypt, encrypt } from "@folio/connectors-basic";
import { type AssistantChannelRow, Database, type DbRequest } from "@folio/db";
import { Clock, Effect, Option, Redacted } from "effect";
import { chartsAsText } from "@/lib/core/assistant-chart";
import { config } from "@/lib/server/platform/config";
import { forUser } from "@/lib/server/runtime";
import { emailConfigured, sendEmail, sendTelegram, sendWebhook } from "./channel-senders";
import { emailSubject, markdownToHtml, splitText } from "./channel-text";

// Folio's side of the bot's channels: which of the owner's channels the bot may use, and a send
// through one. A channel's secret is sealed with SECRETS_KEY and opened only here, for a send.

export const CHANNEL_KINDS = ["telegram", "email", "webhook"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

/** What the assistant signs its email with when the owner has not named it. */
const DEFAULT_SENDER_NAME = "Your Folio assistant";

export const sealSecret = (plain: string): Effect.Effect<string> =>
  Effect.promise(() => encrypt(plain, config("SECRETS_KEY")));

/** A secret that no longer opens (a rotated SECRETS_KEY) reads as none. */
export const openSecret = (
  sealed: string | null,
): Effect.Effect<Option.Option<Redacted.Redacted<string>>> =>
  sealed === null
    ? Effect.succeed(Option.none())
    : Effect.tryPromise(() => decrypt(sealed, config("SECRETS_KEY"))).pipe(
        Effect.map((plain) => Option.some(Redacted.make(plain))),
        Effect.catch(() => Effect.succeed(Option.none())),
      );

export const isLinked = (row: AssistantChannelRow): boolean => row.linkedAt !== null;

/** Email exists only while the deployment can send it; the row waits for it otherwise. */
const isOffered = (row: AssistantChannelRow): boolean => row.kind !== "email" || emailConfigured();

/** Whether the owner's messages from this channel reach the bot. */
export const receives = (row: AssistantChannelRow): boolean =>
  row.kind === "telegram" && row.hookId !== null;

const DESCRIPTIONS: Record<ChannelKind, (row: AssistantChannelRow) => string> = {
  telegram: (row) =>
    `Telegram, the user's own chat with their bot${row.label ? ` @${row.label}` : ""}`,
  email: () => "email to the user's own account address",
  webhook: () => "the user's webhook, which passes your words on to a service they chose",
};

const isKind = (kind: string): kind is ChannelKind =>
  (CHANNEL_KINDS as ReadonlyArray<string>).includes(kind);

/** The owner's channels as the bot may know them: never an address, a URL or a secret. */
const usableChannels: Effect.Effect<
  ReadonlyArray<Channel>,
  never,
  Database | DbRequest
> = Effect.map(
  Effect.flatMap(Database, (db) => db.assistant.channels()),
  (rows) =>
    rows.flatMap(
      (row): ReadonlyArray<Channel> =>
        isKind(row.kind) && isLinked(row) && isOffered(row)
          ? [
              {
                id: row.kind,
                description: DESCRIPTIONS[row.kind](row),
                receives: receives(row),
                isDefault: row.isDefault,
              },
            ]
          : [],
    ),
);

const refused = (reason: string): SendReport => ({ result: "fatal", reason });

/** One message through one of the current owner's linked channels. */
export const deliver = (
  kind: string,
  written: string,
  idempotencyKey: string,
): Effect.Effect<SendReport, never, Database | DbRequest> =>
  Effect.gen(function* () {
    // No channel draws a chart: each gets the chart's numbers as lines.
    const text = chartsAsText(written);
    const store = (yield* Database).assistant;
    const row = (yield* store.channels()).find((candidate) => candidate.kind === kind);
    if (row === undefined || !isLinked(row) || row.target === null)
      return refused(`${kind} is not connected`);
    const sentAt = yield* Clock.currentTimeMillis;
    if (row.kind === "email") {
      // The only recipient is the account's own address, and only the one that was proven.
      const account = yield* store.accountEmail();
      if (account === undefined || account.toLowerCase() !== row.target.toLowerCase())
        return refused("the account email changed since email was connected; connect it again");
      const name = (yield* store.settings()).name ?? DEFAULT_SENDER_NAME;
      return yield* sendEmail({
        idempotencyKey,
        to: row.target,
        subject: emailSubject(text, name),
        text,
        html: markdownToHtml(text),
      });
    }
    if (row.kind === "telegram") {
      const token = yield* openSecret(row.sealedSecret);
      if (Option.isNone(token)) return refused("the Telegram token no longer opens; save it again");
      return yield* sendTelegram(token.value, row.target, splitText(text));
    }
    if (row.kind === "webhook")
      return yield* sendWebhook(
        row.target,
        Option.getOrUndefined(yield* openSecret(row.sealedSecret)),
        text,
        sentAt,
      );
    return refused(`${kind} is not a channel`);
  });

/** The kernel's port, for every owner the host runs. */
export const folioChannelPort: ChannelPort = {
  list: (owner) =>
    forUser(owner, usableChannels).pipe(
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("assistant channels not read").pipe(
            Effect.annotateLogs({ error: error.message }),
          ),
          [],
        ),
      ),
    ),
  send: (message) =>
    forUser(
      message.owner,
      deliver(message.to, message.text, `${message.owner}:${message.id}`),
    ).pipe(
      Effect.catch(() =>
        Effect.succeed<SendReport>({
          result: "retryable",
          reason: "the channel could not be read",
        }),
      ),
      Effect.tap((report) =>
        report.result === "delivered"
          ? Effect.void
          : Effect.logWarning("assistant channel send not delivered").pipe(
              Effect.annotateLogs({ channel: message.to, result: report.result }),
            ),
      ),
    ),
};
