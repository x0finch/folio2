import type { ConnectorId } from "@folio/connectors";
import { Database, type DbRequest, type SnapshotBalanceInput } from "@folio/db";
import { type Context, Data, Effect } from "effect";
import { ConnectorRegistry } from "@/lib/server/connectors/registry";
import { categorizeFields } from "@/lib/server/creds";
import { createImporter, type ImportCounts, type ImportDeps, parseImportLine } from "./import";

// POST /api/import: streams NDJSON to rebuild accounts / history in one pass with id remapping. Accounts with secrets
// import with encCredentials=null (missing credentials, to be completed).

const MB = 1024 * 1024;
/** The largest upload `/api/import` reads; years of hourly snapshots export to well under this. */
export const IMPORT_MAX_BYTES = 64 * MB;
/** One NDJSON record; the largest real one is a snapshot holding every balance of a big DeFi account. */
export const IMPORT_MAX_LINE_BYTES = 1 * MB;

/** The upload is over one of the caps; the message is the user's. */
export class ImportTooLarge extends Data.TaggedError("web/ImportTooLarge")<{
  readonly limit: "file" | "line";
}> {
  override get message(): string {
    return this.limit === "file"
      ? `file too large: imports are limited to ${IMPORT_MAX_BYTES / MB} MB`
      : `a line is longer than ${IMPORT_MAX_LINE_BYTES / MB} MB: is this a Folio export?`;
  }
}

const NEWLINE = 0x0a;

// Counts bytes, not decoded characters, so the caps hold whatever the text is; the string buffer is
// only ever as large as one line.
const makeSizeGate = () => {
  let total = 0;
  let line = 0;
  return (chunk: Uint8Array): ImportTooLarge | undefined => {
    total += chunk.byteLength;
    if (total > IMPORT_MAX_BYTES) return new ImportTooLarge({ limit: "file" });
    let start = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl >= 0; nl = chunk.indexOf(NEWLINE, start)) {
      if (line + nl - start > IMPORT_MAX_LINE_BYTES) return new ImportTooLarge({ limit: "line" });
      line = 0;
      start = nl + 1;
    }
    line += chunk.byteLength - start;
    return line > IMPORT_MAX_LINE_BYTES ? new ImportTooLarge({ limit: "line" }) : undefined;
  };
};

// `request` is the request's connection and user; `ImportDeps`' `R` is `never`, so db ops get it provided here.
const depsFrom = (
  transfer: Database["Service"]["transfer"],
  specs: ConnectorRegistry["Service"]["specs"],
  request: Context.Context<DbRequest>,
): ImportDeps => ({
  categorize: (connectorId) => {
    const f = categorizeFields(specs[connectorId as ConnectorId] ?? []);
    return { publicKeys: f.public, semiKeys: f.semi, secretKeys: f.secret };
  },
  importToken: (t, refs) =>
    Effect.map(transfer.importToken(t, refs), (id) => ({ id })).pipe(Effect.provide(request)),
  importAccount: (input) =>
    transfer
      .importAccount({ ...input, connectorId: input.connectorId as ConnectorId })
      .pipe(Effect.provide(request)),
  importSnapshot: (accountId, input) =>
    Effect.asVoid(
      transfer
        .importSnapshot(accountId, {
          ...input,
          balances: input.balances.map((b) => ({
            ...b,
            kind: b.kind as SnapshotBalanceInput["kind"],
          })),
        })
        .pipe(Effect.provide(request), Effect.orDie),
    ),
  importManualActivity: (accountId, tokenId, input) =>
    Effect.asVoid(
      transfer
        .importManualActivity(accountId, tokenId, input)
        .pipe(Effect.provide(request), Effect.orDie),
    ),
});

export const importData = Effect.fn("importData")(function* (
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  return yield* Effect.gen(function* () {
    const importer = createImporter(
      depsFrom(
        (yield* Database).transfer,
        (yield* ConnectorRegistry).specs,
        yield* Effect.context<DbRequest>(),
      ),
    );
    const decoder = new TextDecoder();
    const oversized = makeSizeGate();
    let buffer = "";
    for (;;) {
      const { done, value } = yield* Effect.promise(() => reader.read());
      if (done) break;
      const tooLarge = oversized(value);
      if (tooLarge) return yield* tooLarge;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const rec = parseImportLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (rec) yield* importer.apply(rec);
        nl = buffer.indexOf("\n");
      }
    }
    const last = parseImportLine(buffer);
    if (last) yield* importer.apply(last);
    return importer.counts;
  }).pipe(
    Effect.map((counts) => ({ kind: "ok", counts }) as const),
    // Stops the upload: nothing past the cap is read.
    Effect.catchTag("web/ImportTooLarge", (e) =>
      Effect.as(Effect.ignore(Effect.tryPromise(() => reader.cancel())), {
        kind: "too-large",
        message: e.message,
      } as const),
    ),
    Effect.catch((e) => Effect.succeed({ kind: "rejected", message: e.message } as const)),
    Effect.catchDefect((d) =>
      Effect.succeed({
        kind: "failed",
        message: d instanceof Error ? d.message : String(d),
      } as const),
    ),
  );
});

// Re-exported so clients depend on what the API returns; the shape's source is ./import.
export type { ImportCounts };
