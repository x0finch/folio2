import { Database, inOneTransaction } from "@folio/db";
import { Cause, Data, Effect } from "effect";
import { isManual } from "@/lib/core/manual";
import { refillManualPrices } from "@/lib/server/prices/daily";
import { startAccountRound } from "@/lib/server/sync/round-start";
import { createImporter, type ImportCounts, ImportError, NOT_A_BACKUP } from "./import";

// POST /api/import: an import lands whole or not at all. The upload is read and every line checked before the
// first write, so no transaction stays open while a slow client sends; then the kept bytes are applied in one
// transaction. Keeping bytes rather than decoded records bounds memory by the file cap. Accounts with secrets
// import without them (missing credentials, to be completed).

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
// only ever as large as one line. A backup opens with its short meta line, so a first line over the cap
// means another kind of file.
const makeSizeGate = () => {
  let total = 0;
  let line = 0;
  let first = true;
  const lineTooLong = () =>
    first ? new ImportError({ reason: NOT_A_BACKUP }) : new ImportTooLarge({ limit: "line" });
  return (chunk: Uint8Array): ImportTooLarge | ImportError | undefined => {
    total += chunk.byteLength;
    if (total > IMPORT_MAX_BYTES) return new ImportTooLarge({ limit: "file" });
    let start = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl >= 0; nl = chunk.indexOf(NEWLINE, start)) {
      if (line + nl - start > IMPORT_MAX_LINE_BYTES) return lineTooLong();
      line = 0;
      first = false;
      start = nl + 1;
    }
    line += chunk.byteLength - start;
    return line > IMPORT_MAX_LINE_BYTES ? lineTooLong() : undefined;
  };
};

const makeLineSplitter = () => {
  const decoder = new TextDecoder();
  let rest = "";
  return {
    push: (chunk: Uint8Array): string[] => {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      return lines;
    },
    end: (): string => rest + decoder.decode(),
  };
};

const applyAll = (chunks: readonly Uint8Array[], importer: ReturnType<typeof createImporter>) =>
  Effect.gen(function* () {
    const lines = makeLineSplitter();
    for (const chunk of chunks) {
      for (const text of lines.push(chunk)) yield* importer.apply(text);
    }
    yield* importer.apply(lines.end());
  });

/**
 * What adding the same accounts by hand starts: manual holdings priced at the market now rather than
 * after the next round, and this user's own first sync of each synced account the file brought, so no
 * row passes the exporter's sync age off as theirs. Best effort: the import has already landed.
 */
const startWorkFor = (accounts: readonly { readonly id: string; readonly created: boolean }[]) =>
  Effect.gen(function* () {
    const db = yield* Database;
    for (const { id, created } of accounts) {
      const account = yield* db.accounts.getById(id);
      if (!account || account.archivedAt != null) continue;
      if (isManual(account.connectorId)) yield* refillManualPrices(id);
      else if (created) yield* startAccountRound(account);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("work after import not started").pipe(
        Effect.annotateLogs("error", Cause.pretty(cause)),
      ),
    ),
  );

/**
 * `write` checks the whole upload, then applies it in one transaction. `check` stops after the checks and writes
 * nothing, so the user isn't asked to confirm a merge for a file that would be refused.
 */
export const importData = Effect.fn("importData")(function* (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  mode: "write" | "check" = "write",
) {
  return yield* Effect.gen(function* () {
    const importer = createImporter();
    const oversized = makeSizeGate();
    const lines = makeLineSplitter();
    const chunks: Uint8Array[] = [];
    let line = 0;
    for (;;) {
      const { done, value } = yield* Effect.promise(() => reader.read());
      if (done) break;
      const refused = oversized(value);
      if (refused) return yield* refused;
      if (mode === "write") chunks.push(value);
      for (const text of lines.push(value)) yield* importer.check(text, ++line);
    }
    yield* importer.check(lines.end(), ++line, true);
    yield* importer.finish;
    if (mode === "write") {
      yield* inOneTransaction(applyAll(chunks, importer));
      yield* startWorkFor(importer.accounts());
    }
    return importer.summary();
  }).pipe(
    Effect.map((summary) => ({ kind: "ok", ...summary }) as const),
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

/** What `/api/import` answers on success; `imported` counts what landed, `added` the part of it that's new. */
export interface ImportResult {
  readonly imported: ImportCounts;
  readonly added: ImportCounts;
  readonly unknown: number;
}
