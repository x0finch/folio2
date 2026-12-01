import { type BotConfig, BotStore, type Capability, makeBot, makeHost } from "@folio/bot";
import {
  makeRecordingTransport,
  makeScriptedBrain,
  recordingTransportLayer,
  scriptedBrainLayer,
} from "@folio/bot/testing";
import { Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import { postgresBotStore } from "@/lib/server/assistant/store";
import { sql } from "../_kit/database";

// The kernel's own rig, with the Postgres store in place of the memory one: bots built on it run
// against a real (PGlite) database, and a test "restarts" by building a new bot over the same rows.

export const OWNER = "assistant-kernel-owner";

export const makeRig = (capabilities: ReadonlyArray<Capability> = []) => {
  const store = postgresBotStore();
  const brain = makeScriptedBrain();
  const transport = makeRecordingTransport();
  const layer = Layer.mergeAll(
    Layer.succeed(BotStore, store),
    scriptedBrainLayer(brain),
    recordingTransportLayer(transport),
    Logger.layer([]),
  );
  const config = (owner: string, extra?: Partial<BotConfig>): BotConfig => ({
    owner,
    capabilities,
    ...extra,
  });
  return {
    store,
    brain,
    transport,
    boot: (extra?: Partial<BotConfig>, owner = OWNER) =>
      makeBot(config(owner, extra)).pipe(Effect.provide(layer)),
    host: makeHost((owner) => config(owner)).pipe(Effect.provide(layer)),
  };
};

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

/** Makes `owner` one the host ticks: a key and a default model. */
export const enableAssistant = async (owner: string): Promise<void> => {
  await sql(
    "INSERT INTO assistant_settings (user_id, default_model, updated_at) VALUES (?, 'anthropic:claude-test', 0) ON CONFLICT (user_id) DO UPDATE SET default_model = excluded.default_model",
    owner,
  );
  await sql(
    "INSERT INTO model_keys (user_id, provider, sealed_key, last4, updated_at) VALUES (?, 'anthropic', 'not-a-real-ciphertext', 'abcd', 0) ON CONFLICT DO NOTHING",
    owner,
  );
};

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
