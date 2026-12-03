import { CONVERSATION, Transport } from "@folio/bot";
import { Effect, Layer } from "effect";
import { folioChannelPort } from "./channel-port";

// Where the assistant's messages go. The conversation is read straight from the outbox, so a message
// to it is delivered the moment it is written there; anything else goes through one of the owner's
// channels.

export const folioTransportLayer: Layer.Layer<Transport> = Layer.sync(Transport, () =>
  Transport.of({
    send: (message) =>
      message.to === CONVERSATION ? Effect.succeed("delivered") : folioChannelPort.send(message),
  }),
);
