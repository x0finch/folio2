import {
  isProvider,
  ModelSource,
  ModelUnavailable,
  type Provider,
  parseModelRef,
  resolveModel,
} from "@folio/bot-effect-ai";
import { decrypt, encrypt } from "@folio/connectors-basic";
import { Database, type ModelKeyRow } from "@folio/db";
import { Effect, Layer, Option, Redacted } from "effect";
import { config } from "@/lib/server/platform/config";
import { forUser } from "@/lib/server/runtime";

// Model keys are sealed with SECRETS_KEY like account secrets, opened only where a request needs
// them, and leave the server only as their last four characters.

const SHOWN_CHARS = 4;

export const lastCharsOf = (key: string): string => key.slice(-SHOWN_CHARS);

export const sealModelKey = (plain: string): Effect.Effect<string> =>
  Effect.promise(() => encrypt(plain, config("SECRETS_KEY")));

/** A key that no longer opens (corrupt row, rotated SECRETS_KEY) counts as no key. */
const openModelKey = (
  row: Pick<ModelKeyRow, "sealedKey">,
): Effect.Effect<Option.Option<Redacted.Redacted<string>>> =>
  Effect.tryPromise(() => decrypt(row.sealedKey, config("SECRETS_KEY"))).pipe(
    Effect.map((plain) => Option.some(Redacted.make(plain))),
    Effect.catch(() => Effect.succeed(Option.none())),
  );

/** Every stored key, opened: for listing models, which needs them all. */
export const openAllModelKeys = (
  rows: ReadonlyArray<ModelKeyRow>,
): Effect.Effect<Partial<Record<Provider, Redacted.Redacted<string>>>> =>
  Effect.map(
    Effect.forEach(rows, (row) =>
      Effect.map(openModelKey(row), (opened) =>
        isProvider(row.provider) && Option.isSome(opened)
          ? [[row.provider, opened.value] as const]
          : [],
      ),
    ),
    (pairs) => Object.fromEntries(pairs.flat()),
  );

const resolveFor: ModelSource["Service"]["resolve"] = (owner, requested, role) =>
  forUser(
    owner,
    Effect.gen(function* () {
      const store = (yield* Database).assistant;
      const [settings, rows] = yield* Effect.all([store.settings(), store.keys()]);
      const defaultModel = settings.defaultModel ?? undefined;
      const choreModel = settings.choreModel ?? undefined;
      const fallback = role === "chore" ? choreModel : defaultModel;
      const provider =
        requested?.provider ?? Option.getOrUndefined(parseModelRef(fallback ?? ""))?.provider;
      // Only the key this run uses is opened.
      const row = rows.find((candidate) => candidate.provider === provider);
      const opened = row === undefined ? Option.none() : yield* openModelKey(row);
      const keys =
        provider === undefined || Option.isNone(opened) ? {} : { [provider]: opened.value };
      return yield* resolveModel({ keys, defaultModel, choreModel }, requested, role);
    }),
  ).pipe(
    Effect.catch((error) =>
      error instanceof ModelUnavailable ? Effect.fail(error) : Effect.die(error),
    ),
  );

/**
 * Which model and key a run uses: the conversation's pick, else the owner's default; a chore asks
 * for the owner's model for chores.
 */
export const folioModelSourceLayer: Layer.Layer<ModelSource> = Layer.sync(ModelSource, () =>
  ModelSource.of({ resolve: resolveFor }),
);
