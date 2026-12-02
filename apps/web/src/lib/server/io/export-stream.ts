import type { Database, DbRequest } from "@folio/db";
import { Effect, Stream } from "effect";
import type { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { endRecord, metaRecord, ndjsonLine } from "./records";
import { SECTIONS } from "./sections";

const encoder = new TextEncoder();

type Services = ConnectorRegistry | Database | DbRequest;

// The body is pulled after the handler returns, so the request's services are captured now and provided to the stream.
export const exportStream = (): Effect.Effect<ReadableStream<Uint8Array>, never, Services> =>
  Effect.map(Effect.context<Services>(), (context) => {
    const counts: Record<string, number> = {};
    const counted = (type: string) =>
      Effect.sync(() => {
        counts[type] = (counts[type] ?? 0) + 1;
      });
    return SECTIONS.reduce<Stream.Stream<unknown, never, Services>>(
      (stream, section) =>
        Stream.concat(
          stream,
          Stream.tap(section.export, () => counted(section.type)),
        ),
      Stream.make(metaRecord(Date.now())),
    ).pipe(
      // Lazy: the counts are only final once every section has streamed.
      Stream.concat(Stream.sync(() => endRecord(counts))),
      Stream.map((record) => encoder.encode(ndjsonLine(record))),
      Stream.provideContext(context),
      Stream.toReadableStream(),
    );
  });
