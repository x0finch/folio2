import { Effect, Option, Schema } from "effect";
import type { BotContext, Capability, RunContext } from "../capability";
import { SEND } from "../capability";
import { CONVERSATION } from "../constants";
import { type BotTool, type SendReport, type SendResult, ToolError } from "../ports";
import { relativeTime } from "../timeline";
import type { BotMessage } from "../types";

export const CHANNELS = "channels";
export const SEND_TO_CHANNEL = "send_to_channel";

export const DEFAULT_MAX_CHANNEL_SENDS_PER_RUN = 3;
/** In any 24 hours, not per calendar day: no zone is needed and no midnight resets a burst. */
export const DEFAULT_MAX_CHANNEL_SENDS_PER_DAY = 20;
export const MAX_CHANNEL_TEXT_CHARS = 10_000;
const DAY_MS = 86_400_000;
/** Failed and dropped sends the picture repeats, newest first. */
const RECENT_FAILURES = 3;
const RECENT_SENDS = 10;

/**
 * A place outside the bot's own conversation where its owner can be reached: what the host
 * connected for this owner. The kernel knows a channel only by its id and these words.
 */
export interface Channel {
  /** What messages carry in `to`, and what the brain names. */
  readonly id: string;
  /** What it is, as the brain reads it; never an address, a URL or a secret. */
  readonly description: string;
  /** The owner can write to the bot from it, and is answered there. */
  readonly receives: boolean;
  readonly isDefault: boolean;
}

/**
 * What the host implements: the owner's connected channels, and a send to one of them. An inbound
 * message arrives through `Bot.receive` as the owner's message whose `source` is the channel id,
 * so its reply goes back there.
 */
export interface ChannelPort {
  readonly list: (owner: string) => Effect.Effect<ReadonlyArray<Channel>>;
  readonly send: (message: BotMessage) => Effect.Effect<SendResult | SendReport>;
}

export interface ChannelsConfig {
  readonly port: ChannelPort;
  readonly maxPerRun: number;
  readonly maxPerDay: number;
  /** Where the owner connects a channel, told to the brain when none is connected. */
  readonly connectHint: string;
}

const SendArgs = Schema.Struct({
  text: Schema.String,
  channel: Schema.optional(Schema.String),
  urgent: Schema.optional(Schema.Boolean),
});
const decodeSend = Schema.decodeUnknownOption(SendArgs);

const isChannelMessage = (message: Pick<BotMessage, "to">): boolean => message.to !== CONVERSATION;

/** Channel messages that count toward the day: what was sent or may still go, never a refused one. */
const countsToward = (message: BotMessage): boolean =>
  isChannelMessage(message) &&
  !message.reply &&
  message.system !== true &&
  (message.status === "sent" ||
    message.status === "pending" ||
    message.status === "sending" ||
    message.status === "unknown");

const sentInLastDay = (ctx: BotContext) =>
  Effect.map(ctx.messages(), (messages) =>
    messages.filter((message) => countsToward(message) && message.createdAt > ctx.now - DAY_MS),
  );

const listLine = (channel: Channel): string =>
  `- ${channel.id}: ${channel.description}${channel.receives ? "; the user can also write to you from it" : "; send only"}${channel.isDefault ? " (default)" : ""}`;

const failureLine = (message: BotMessage, now: number): string =>
  `- [${relativeTime(now - message.createdAt)}] to ${message.to}: ${message.status}${message.reason ? ` (${message.reason})` : ""}`;

/**
 * Reaching the owner outside the bot's own conversation, through whatever channels the host
 * connected: the picture names them, `channels` lists them with recent sends, and
 * `send_to_channel` queues a message to one. Quiet hours and every other delivery rule apply as to
 * any message; a private exchange never leaves the app.
 */
export const channels = (config: Partial<ChannelsConfig> & Pick<ChannelsConfig, "port">) => {
  const { port, maxPerRun, maxPerDay, connectHint } = {
    maxPerRun: DEFAULT_MAX_CHANNEL_SENDS_PER_RUN,
    maxPerDay: DEFAULT_MAX_CHANNEL_SENDS_PER_DAY,
    connectHint: "",
    ...config,
  };
  const noneConnected =
    `The user has connected no channel outside this conversation, so you reach them only here. ${connectHint}`.trim();

  const sendTool = (ctx: RunContext): BotTool => ({
    name: SEND_TO_CHANNEL,
    description: `Send the user a message through a channel outside this conversation (the ones listed under "Your channels"): for what they asked to receive there, or what they should see when they are away from this app. Leave out channel to use their default. The message also shows in the app's conversation, and your final text still goes where this run's instruction says: do not repeat one in the other, a line saying it was sent is enough. Delivered when this run ends; quiet hours apply as "The user's local time" says, and urgent works as it does for notify. At most ${maxPerRun} a run and ${maxPerDay} in any 24 hours. Write plain text or light markdown (bold, lists, links). Returns the channel it was queued for. One that does not arrive is named under "Your channels" in your next run; nothing named there means it arrived, and the channels tool shows each one's status.`,
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The message." },
        channel: {
          type: "string",
          description: "A channel id from your channels; default the user's default channel.",
        },
        urgent: {
          type: "boolean",
          description: "Marks it urgent, under the same rule as notify's urgent.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    execute: (args) =>
      Effect.gen(function* () {
        const input = decodeSend(args);
        if (Option.isNone(input))
          return yield* new ToolError({
            reason: "expected { text: string, channel?: string, urgent?: boolean }",
          });
        const text = input.value.text.trim();
        if (text === "") return yield* new ToolError({ reason: "text cannot be empty" });
        if (text.length > MAX_CHANNEL_TEXT_CHARS)
          return yield* new ToolError({
            reason: `text is ${text.length} characters; the limit is ${MAX_CHANNEL_TEXT_CHARS}. Nothing was sent.`,
          });
        const connected = yield* port.list(ctx.owner);
        if (connected.length === 0)
          return yield* new ToolError({ reason: `${noneConnected} Nothing was sent.` });
        const named = input.value.channel?.trim();
        const target =
          named === undefined || named === ""
            ? (connected.find((channel) => channel.isDefault) ?? connected[0])
            : connected.find((channel) => channel.id === named);
        if (target === undefined)
          return yield* new ToolError({
            reason: `there is no channel "${named}"; the user's channels are ${connected.map((channel) => channel.id).join(", ")}. Nothing was sent.`,
          });
        const queued = ctx.draft
          .changes()
          .flatMap((change) => (change._tag === "MessagePut" ? [change.message] : []))
          .filter(isChannelMessage);
        if (queued.some((message) => message.to === target.id && message.text === text))
          return yield* new ToolError({
            reason: `this run has already queued exactly this text for ${target.id}; it is delivered once, do not send it again`,
          });
        if (queued.length >= maxPerRun)
          return yield* new ToolError({
            reason: `this run has queued its ${maxPerRun} channel messages; put the rest together in one. Nothing was sent.`,
          });
        const lastDay = yield* sentInLastDay(ctx);
        if (lastDay.length + queued.length >= maxPerDay)
          return yield* new ToolError({
            reason: `${maxPerDay} channel messages have gone out in the last 24 hours, the most there may be; wait, or tell the user here. Nothing was sent.`,
          });
        const urgent = input.value.urgent === true;
        const message = ctx.draft.send({ text, to: target.id, urgent });
        return {
          id: message.id,
          channel: target.id,
          message: `Queued for ${target.id}; the user has not seen it yet. It is delivered when this run ends${urgent ? ", at any hour" : ", after quiet hours if it is night"}.`,
        };
      }),
  });

  const listTool = (ctx: RunContext): BotTool => ({
    name: CHANNELS,
    description: `The user's channels outside this conversation, and what you sent through them lately with whether it arrived (status sent, pending, failed with the reason, or dropped). Use it before relying on a channel you have not used for a while, or when the user asks whether something reached them.`,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: () =>
      Effect.gen(function* () {
        const connected = yield* port.list(ctx.owner);
        const recent = (yield* ctx.messages())
          .filter(isChannelMessage)
          .toReversed()
          .slice(0, RECENT_SENDS);
        return {
          channels: connected.map((channel) => ({
            id: channel.id,
            description: channel.description,
            can_receive: channel.receives,
            default: channel.isDefault,
          })),
          ...(connected.length === 0 && { note: noneConnected }),
          sent_in_last_24h: (yield* sentInLastDay(ctx)).length,
          limit_per_24h: maxPerDay,
          recent: recent.map((message) => ({
            to: message.to,
            when: relativeTime(ctx.now - message.createdAt),
            status: message.status,
            ...(message.reason !== undefined && { reason: message.reason }),
            text: message.text.slice(0, 200),
          })),
        };
      }),
  });

  const capability: Capability = {
    name: "channels",
    recall: (ctx) =>
      Effect.gen(function* () {
        if (ctx.trigger.private) return [];
        const connected = yield* port.list(ctx.owner);
        const lines =
          connected.length === 0
            ? [noneConnected]
            : [
                `Places outside this conversation where you can reach the user, with ${SEND_TO_CHANNEL}:`,
                ...connected.map(listLine),
              ];
        const source = ctx.trigger.events.find(
          (event) => event.source !== undefined && event.source !== CONVERSATION,
        )?.source;
        if (source !== undefined) {
          const via = connected.find((channel) => channel.id === source);
          lines.push(
            `The user wrote this through ${via === undefined ? source : `${source} (${via.description})`}: your final text goes back there.`,
          );
        }
        const failed = (yield* ctx.messages())
          .filter(
            (message) =>
              isChannelMessage(message) &&
              (message.status === "failed" || message.status === "dropped") &&
              message.createdAt > ctx.now - DAY_MS,
          )
          .toReversed()
          .slice(0, RECENT_FAILURES);
        if (failed.length > 0)
          lines.push(
            "Channel messages that did not arrive:",
            ...failed.map((message) => failureLine(message, ctx.now)),
          );
        return [{ title: "Your channels", body: lines.join("\n") }];
      }),
    // In private mode only the reply is said, and it stays in the app.
    tools: (tools, ctx) => (ctx.trigger.private ? tools : [...tools, listTool(ctx), sendTool(ctx)]),
    beforeSend: (message, ctx) =>
      Effect.gen(function* () {
        if (!isChannelMessage(message)) return SEND;
        if (message.private === true)
          return { _tag: "Drop", reason: "a private exchange never leaves the app" };
        if (message.reply || message.system === true) return SEND;
        const sent = (yield* sentInLastDay(ctx)).filter(
          (other) => other.status === "sent" && other.id !== message.id,
        );
        if (sent.length >= maxPerDay)
          return {
            _tag: "Drop",
            reason: `limit of ${maxPerDay} channel messages in 24 hours reached`,
          };
        return SEND;
      }),
  };
  return capability;
};
