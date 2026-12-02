import { Data, Effect, Schema } from "effect";
import { describeIssue, EXPORT_VERSION, MetaRecord, OLDEST_IMPORTABLE_VERSION } from "./records";
import { type ImportCounts, type ImportState, SECTIONS } from "./sections";

/** The file can't be imported as it stands; the message is the user's and carries no values from the file. */
export class ImportError extends Data.TaggedError("web/ImportError")<{ readonly reason: string }> {
  override get message(): string {
    return this.reason;
  }
}

const READABLE = `v${OLDEST_IMPORTABLE_VERSION} to v${EXPORT_VERSION}`;

const checkVersion = (version: unknown): ImportError | undefined => {
  if (
    typeof version === "number" &&
    version >= OLDEST_IMPORTABLE_VERSION &&
    version <= EXPORT_VERSION
  ) {
    return undefined;
  }
  return new ImportError({
    reason:
      typeof version === "number" && version < OLDEST_IMPORTABLE_VERSION
        ? `export file too old (v${version}); this version reads ${READABLE}; re-export with a newer version`
        : `unsupported export version: ${String(version)} (expected ${READABLE})`,
  });
};

const sectionOf = new Map<unknown, (typeof SECTIONS)[number]>(SECTIONS.map((s) => [s.type, s]));

/** One import's id maps and counts; `apply` takes the file's records in order. */
export function createImporter() {
  const state: ImportState = {
    tokens: new Map(),
    portfolios: new Map(),
    accounts: new Map(),
    tags: new Map(),
  };
  const counts = Object.fromEntries(SECTIONS.map((s) => [s.count, 0])) as ImportCounts;
  let metaSeen = false;

  const apply = (record: Record<string, unknown>, line: number) =>
    Effect.gen(function* () {
      if (record.type === "meta") {
        const meta = yield* Schema.decodeUnknownEffect(MetaRecord)(record).pipe(
          Effect.mapError(
            (e) => new ImportError({ reason: `line ${line} (meta): ${describeIssue(e.issue)}` }),
          ),
        );
        const unreadable = checkVersion(meta.version);
        if (unreadable) return yield* unreadable;
        metaSeen = true;
        return;
      }
      if (!metaSeen) {
        return yield* new ImportError({
          reason: "missing meta header (first line must be type:meta)",
        });
      }
      // Unknown types are skipped: a newer file can still restore what this version knows.
      const section = sectionOf.get(record.type);
      if (!section) return;
      const landed = yield* section.import(record, state).pipe(
        Effect.mapError(
          (e) =>
            new ImportError({
              reason: `line ${line} (${section.type}): ${describeIssue(e.issue)}`,
            }),
        ),
      );
      if (landed) counts[section.count]++;
    });

  return { apply, counts };
}

export type { ImportCounts };
