import type { Database, DbRequest } from "@folio/db";
import { Effect, Stream } from "effect";
import type { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { metaRecord, ndjsonLine } from "./records";
import { SECTIONS } from "./sections";

const encoder = new TextEncoder();

// The body is pulled after the handler returns, so the request's services are captured now and provided to the stream.
export const exportStream = (): Effect.Effect<
  ReadableStream<Uint8Array>,
  never,
  ConnectorRegistry | Database | DbRequest
> =>
  Effect.map(Effect.context<ConnectorRegistry | Database | DbRequest>(), (context) =>
    SECTIONS.reduce<Stream.Stream<unknown, never, ConnectorRegistry | Database | DbRequest>>(
      (stream, section) => Stream.concat(stream, section.export),
      Stream.make(metaRecord(Date.now())),
    ).pipe(
      Stream.map((record) => encoder.encode(ndjsonLine(record))),
      Stream.provideContext(context),
      Stream.toReadableStream(),
    ),
  );
