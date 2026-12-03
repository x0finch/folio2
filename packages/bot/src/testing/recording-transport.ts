import { Effect, Layer } from "effect";
import { type SendReport, type SendResult, Transport } from "../ports";
import type { BotMessage } from "../types";

export interface RecordingTransport {
  readonly service: Transport["Service"];
  /** Every send attempt, delivered or not. */
  readonly attempts: ReadonlyArray<BotMessage>;
  readonly delivered: () => ReadonlyArray<BotMessage>;
  /** Results for the next sends, in order; after they run out every send is delivered. */
  readonly respond: (...results: ReadonlyArray<SendResult | SendReport>) => void;
}

export const makeRecordingTransport = (): RecordingTransport => {
  const attempts: Array<BotMessage> = [];
  const delivered: Array<BotMessage> = [];
  const results: Array<SendResult | SendReport> = [];
  return {
    attempts,
    delivered: () => delivered,
    respond: (...next) => {
      results.push(...next);
    },
    service: Transport.of({
      send: (message) =>
        Effect.sync(() => {
          attempts.push(message);
          const result = results.shift() ?? "delivered";
          if (result === "delivered") delivered.push(message);
          return result;
        }),
    }),
  };
};

export const recordingTransportLayer = (transport: RecordingTransport) =>
  Layer.succeed(Transport, transport.service);
