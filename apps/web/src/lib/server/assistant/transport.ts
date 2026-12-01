import { CONVERSATION, Transport } from "@folio/bot";
import { Effect, Layer } from "effect";

// Where the assistant's messages go. The conversation is read straight from the outbox, so a message
// to it is delivered the moment it is written there; no other channel exists yet.

export const folioTransportLayer: Layer.Layer<Transport> = Layer.sync(Transport, () =>
  Transport.of({
    send: (message) => Effect.succeed(message.to === CONVERSATION ? "delivered" : "fatal"),
  }),
);
