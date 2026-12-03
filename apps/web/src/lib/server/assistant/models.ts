import { createHash } from "node:crypto";
import { listAllModels, type ProviderModels } from "@folio/bot-effect-ai";
import { Database, InvalidInput, type ModelKeyRow } from "@folio/db";
import { Effect } from "effect";
import { z } from "zod";
import { createMemoryCache } from "@/lib/server/platform/memory-cache";
import { serverFn } from "@/lib/server/server-fn";
import { modelBaseUrls, withProviderHttp } from "./http";
import { openAllModelKeys } from "./model-keys";
import { PROVIDER_LABELS } from "./readiness";
import { asHandlerFailure, resumeIfStalled } from "./state";

// The models an owner can pick, listed with their own keys. Lists are cached per key set: a saved
// or removed key changes the set, so it is listed afresh without anyone clearing the cache.

/** Providers add models rarely; a refresh on demand covers the rest. */
const MODEL_LIST_TTL_MS = 30 * 60 * 1000;
const MODEL_LIST_CACHE_MAX_BYTES = 8 * 1024 * 1024;

const cache = createMemoryCache<ReadonlyArray<ProviderModels>>({
  maxBytes: MODEL_LIST_CACHE_MAX_BYTES,
  ttlMs: MODEL_LIST_TTL_MS,
});

// Ciphertexts are unique per save, so the digest names one owner's current keys and nobody else's.
const keySetOf = (rows: ReadonlyArray<ModelKeyRow>): string =>
  createHash("sha256")
    .update(rows.map((row) => `${row.provider}\n${row.sealedKey}`).join("\n"))
    .digest("hex");

const listFor = (rows: ReadonlyArray<ModelKeyRow>, refresh: boolean) =>
  Effect.gen(function* () {
    if (rows.length === 0) return [];
    const key = keySetOf(rows);
    const cached = refresh ? undefined : cache.get(key);
    if (cached) return cached;
    const listed = yield* withProviderHttp(
      listAllModels(yield* openAllModelKeys(rows), { baseUrls: modelBaseUrls() }),
    );
    // A provider that failed is asked again next time instead of staying empty for the TTL.
    if (listed.every((entry) => entry._tag === "Listed"))
      cache.set(key, listed, JSON.stringify(listed).length);
    return listed;
  });

const listedModels = (refresh: boolean) =>
  Effect.flatMap(
    Effect.flatMap(Database, (db) => db.assistant.keys()),
    (rows) => listFor(rows, refresh),
  );

export const ListModelsInput = z.object({ refresh: z.boolean().optional() }).default({});

export const handleListModels = serverFn("listModels")(function* (
  data: z.infer<typeof ListModelsInput>,
) {
  const listed = yield* listedModels(data.refresh === true);
  return listed.map((entry) =>
    entry._tag === "Listed"
      ? {
          provider: entry.provider,
          label: PROVIDER_LABELS[entry.provider],
          ok: true,
          detail: null,
          models: entry.models.map((model) => ({
            ref: model.ref,
            id: model.id,
            name: model.name,
            contextLength: model.contextLength ?? null,
          })),
        }
      : {
          provider: entry.provider,
          label: PROVIDER_LABELS[entry.provider],
          ok: false,
          detail: entry.detail,
          models: [],
        },
  );
});

export const SetDefaultModelInput = z.object({ ref: z.string().min(1) });

/** `null` clears it: chores then run on the default model. */
export const SetChoreModelInput = z.object({ ref: z.string().min(1).nullable() });

/** Only a model the owner's keys can list may be the default. */
export const handleSetDefaultModel = serverFn("setDefaultModel")(function* (
  data: z.infer<typeof SetDefaultModelInput>,
) {
  const listed = yield* listedModels(false);
  const known = listed.some(
    (entry) => entry._tag === "Listed" && entry.models.some((model) => model.ref === data.ref),
  );
  if (!known)
    return yield* new InvalidInput({
      what: "default model",
      why: "not among the models your keys can use",
    });
  yield* (yield* Database).assistant.updateSettings({ defaultModel: data.ref });
  yield* resumeIfStalled;
  return { defaultModel: data.ref };
}, asHandlerFailure);

/** A cheaper model for the assistant's small jobs; only one the owner's keys can list. */
export const handleSetChoreModel = serverFn("setChoreModel")(function* (
  data: z.infer<typeof SetChoreModelInput>,
) {
  if (data.ref !== null) {
    const ref = data.ref;
    const listed = yield* listedModels(false);
    const known = listed.some(
      (entry) => entry._tag === "Listed" && entry.models.some((model) => model.ref === ref),
    );
    if (!known)
      return yield* new InvalidInput({
        what: "chore model",
        why: "not among the models your keys can use",
      });
  }
  yield* (yield* Database).assistant.updateSettings({ choreModel: data.ref });
  return { choreModel: data.ref };
}, asHandlerFailure);
