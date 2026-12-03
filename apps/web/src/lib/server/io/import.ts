import { Data, Effect, Schema } from "effect";
import {
  damagedLine,
  describeIssue,
  EndRecord,
  EXPORT_VERSION,
  FIRST_VERSION_WITH_END,
  MetaRecord,
  OLDEST_IMPORTABLE_VERSION,
  parseImportLine,
} from "./records";
import { type ImportCounts, type ImportState, SECTIONS } from "./sections";

/** The file can't be imported as it stands; the message is the user's and carries no values from the file. */
export class ImportError extends Data.TaggedError("web/ImportError")<{ readonly reason: string }> {
  override get message(): string {
    return this.reason;
  }
}

export const NOT_A_BACKUP = "This is not a Folio backup file";
const INCOMPLETE = "This backup is incomplete (it ends early)";
const NOT_A_RECORD = "it isn't a record Folio can read";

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

const sameCounts = (a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => (a[k] ?? 0) === (b[k] ?? 0));
};

const zeroCounts = (): ImportCounts =>
  Object.fromEntries(SECTIONS.map((s) => [s.count, 0])) as ImportCounts;

export interface ImportSummary {
  /** Records that landed per section, whether they added a row or matched one already here. */
  readonly counts: ImportCounts;
  /** The part of `counts` that added a row. */
  readonly added: ImportCounts;
  /** Records of a type this version doesn't know, skipped so a newer file still restores the rest. */
  readonly unknown: number;
}

/**
 * One import: `check` takes every line of the file in order and fails on the first that can't be read, and
 * `finish` fails if the file isn't whole, both writing nothing; `apply` then writes the records `check` accepted,
 * keeping the id maps and counts.
 */
export function createImporter() {
  const state: ImportState = {
    tokens: new Map(),
    portfolios: new Map(),
    accounts: new Map(),
    tags: new Map(),
  };
  const counts = zeroCounts();
  const added = zeroCounts();
  let version: number | undefined;
  let unknown = 0;
  let ended = false;
  const seen: Record<string, number> = {};
  const firstLineOf: Record<string, number> = {};

  const readRecord = (record: Record<string, unknown>, line: number) =>
    Effect.gen(function* () {
      if (version === undefined) {
        if (record.type !== "meta") return yield* new ImportError({ reason: NOT_A_BACKUP });
        const meta = yield* Schema.decodeUnknownEffect(MetaRecord)(record).pipe(
          Effect.mapError(
            (e) => new ImportError({ reason: damagedLine(line, describeIssue("meta", e.issue)) }),
          ),
        );
        if (meta.app !== undefined && meta.app !== "folio") {
          return yield* new ImportError({ reason: NOT_A_BACKUP });
        }
        const unreadable = checkVersion(meta.version);
        if (unreadable) return yield* unreadable;
        version = meta.version as number;
        return;
      }
      if (record.type === "meta") return;
      if (ended) {
        return yield* new ImportError({ reason: `line ${line}: a record after the end record` });
      }
      if (record.type === "end" && version >= FIRST_VERSION_WITH_END) {
        const end = yield* Schema.decodeUnknownEffect(EndRecord)(record).pipe(
          Effect.mapError(
            (e) => new ImportError({ reason: damagedLine(line, describeIssue("end", e.issue)) }),
          ),
        );
        if (!sameCounts(end.counts, seen)) {
          // A type the end record never counted: a line damaged into another record, which says more than "cut short".
          const extra = Object.keys(seen)
            .filter((t) => end.counts[t] === undefined)
            .map((t) => firstLineOf[t] ?? line);
          return yield* new ImportError({
            reason: extra.length > 0 ? damagedLine(Math.min(...extra), NOT_A_RECORD) : INCOMPLETE,
          });
        }
        ended = true;
        return;
      }
      const type = String(record.type);
      seen[type] = (seen[type] ?? 0) + 1;
      firstLineOf[type] ??= line;
      const section = sectionOf.get(record.type);
      if (!section) {
        unknown++;
        return;
      }
      yield* section
        .check(record)
        .pipe(
          Effect.mapError(
            (e) =>
              new ImportError({ reason: damagedLine(line, describeIssue(section.type, e.issue)) }),
          ),
        );
    });

  /** `last` = the file's final line with no newline after it: the one a cut-short file breaks. */
  const check = (text: string, line: number, last = false) =>
    Effect.gen(function* () {
      const parsed = parseImportLine(text);
      if (parsed.kind === "blank") return;
      if (parsed.kind === "record") return yield* readRecord(parsed.record, line);
      if (version === undefined) return yield* new ImportError({ reason: NOT_A_BACKUP });
      return yield* new ImportError({
        reason: last ? INCOMPLETE : damagedLine(line, NOT_A_RECORD),
      });
    });

  const finish = Effect.suspend(() => {
    if (version === undefined) return Effect.fail(new ImportError({ reason: NOT_A_BACKUP }));
    if (version >= FIRST_VERSION_WITH_END && !ended) {
      return Effect.fail(new ImportError({ reason: INCOMPLETE }));
    }
    return Effect.void;
  });

  // The meta and end lines and unknown types write nothing.
  const apply = (text: string) =>
    Effect.gen(function* () {
      const parsed = parseImportLine(text);
      if (parsed.kind !== "record") return;
      const section = sectionOf.get(parsed.record.type);
      if (!section) return;
      // `check` decoded this record already, so a decode failure here is a bug.
      const landed = yield* section.import(parsed.record, state).pipe(Effect.orDie);
      if (landed === "skipped") return;
      counts[section.count]++;
      if (landed === "created") added[section.count]++;
    });

  const summary = (): ImportSummary => ({ counts, added, unknown });
  /** The accounts here the file's accounts landed on, and whether this import created each. */
  const accounts = () => [...state.accounts.values()];

  return { check, finish, apply, summary, accounts };
}

export type { ImportCounts };
