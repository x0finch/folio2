import { inOneTransaction } from "@folio/db";
import { Data, Effect } from "effect";
import { createImporter, type ImportCounts } from "./import";
import { parseImportLine } from "./records";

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
    const apply = (text: string) => {
      const rec = parseImportLine(text);
      return rec ? importer.apply(rec) : Effect.void;
    };
    for (const chunk of chunks) {
      for (const text of lines.push(chunk)) yield* apply(text);
    }
    yield* apply(lines.end());
  });

export const importData = Effect.fn("importData")(function* (
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  return yield* Effect.gen(function* () {
    const importer = createImporter();
    const oversized = makeSizeGate();
    const lines = makeLineSplitter();
    const chunks: Uint8Array[] = [];
    let line = 0;
    const check = (text: string) => {
      line++;
      const rec = parseImportLine(text);
      return rec ? importer.check(rec, line) : Effect.void;
    };
    for (;;) {
      const { done, value } = yield* Effect.promise(() => reader.read());
      if (done) break;
      const tooLarge = oversized(value);
      if (tooLarge) return yield* tooLarge;
      chunks.push(value);
      for (const text of lines.push(value)) yield* check(text);
    }
    yield* check(lines.end());
    yield* inOneTransaction(applyAll(chunks, importer));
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

// Re-exported so clients depend on what the API returns; the shape's source is ./sections.
export type { ImportCounts };
