import { checkKey, PROVIDERS } from "@folio/bot-effect-ai";
import { Database } from "@folio/db";
import { Redacted } from "effect";
import { z } from "zod";
import { serverFn } from "@/lib/server/server-fn";
import { modelBaseUrls, withProviderHttp } from "./http";
import { lastCharsOf, sealModelKey } from "./model-keys";
import { PROVIDER_LABELS } from "./readiness";
import { asHandlerFailure, resumeIfStalled } from "./state";

// The owner's model keys. A key is checked with its provider before it is stored, stored sealed,
// and shown back only as whether it is set and its last four characters.

const KEY_MIN_CHARS = 8;
const KEY_MAX_CHARS = 512;

const Provider = z.enum(PROVIDERS);

export const SaveModelKeyInput = z.object({
  provider: Provider,
  key: z.string().trim().min(KEY_MIN_CHARS).max(KEY_MAX_CHARS),
});

export const RemoveModelKeyInput = z.object({ provider: Provider });

export const handleGetModelKeys = serverFn("getModelKeys")(function* () {
  const rows = yield* (yield* Database).assistant.keys();
  return PROVIDERS.map((provider) => {
    const row = rows.find((candidate) => candidate.provider === provider);
    return {
      provider,
      label: PROVIDER_LABELS[provider],
      set: row !== undefined,
      last4: row?.last4 ?? null,
      checkedAt: row?.checkedAt ?? null,
      ok: row?.checkOk ?? null,
      detail: row?.checkDetail ?? null,
    };
  });
});

/**
 * A key the provider refuses is not stored. One that could not be checked (the provider was
 * unreachable) is stored and marked unchecked, so a passing outage does not lock the owner out.
 */
export const handleSaveModelKey = serverFn("saveModelKey")(function* (
  data: z.infer<typeof SaveModelKeyInput>,
) {
  const { provider } = data;
  const check = yield* withProviderHttp(
    checkKey(provider, Redacted.make(data.key), { baseUrls: modelBaseUrls() }),
  );
  const last4 = lastCharsOf(data.key);
  if (!check.ok && check.failure !== "retryable")
    return { provider, saved: false, ok: false, last4: null, detail: check.detail };
  yield* (yield* Database).assistant.putKey({
    provider,
    sealedKey: yield* sealModelKey(data.key),
    last4,
    checkedAt: Date.now(),
    checkOk: check.ok,
    checkDetail: check.ok ? null : check.detail,
  });
  yield* resumeIfStalled;
  return { provider, saved: true, ok: check.ok, last4, detail: check.ok ? null : check.detail };
}, asHandlerFailure);

export const handleRemoveModelKey = serverFn("removeModelKey")(function* (
  data: z.infer<typeof RemoveModelKeyInput>,
) {
  yield* (yield* Database).assistant.removeKey(data.provider);
  return { ok: true };
});
