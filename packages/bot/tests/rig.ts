import { Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import { type BotConfig, type Capability, makeBot, makeHost } from "../src";
import {
  makeMemoryStore,
  makeRecordingTransport,
  makeScriptedBrain,
  memoryStoreLayer,
  recordingTransportLayer,
  scriptedBrainLayer,
} from "../src/testing";

export const OWNER = "owner-1";

/** One store, brain and transport that outlive any bot built on them, so a test can "restart". */
export const makeRig = (capabilities: ReadonlyArray<Capability> = []) => {
  const store = makeMemoryStore();
  const brain = makeScriptedBrain();
  const transport = makeRecordingTransport();
  const layer = Layer.mergeAll(
    memoryStoreLayer(store),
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
    /** A new bot over the same store: what a process start looks like. */
    boot: (extra?: Partial<BotConfig>, owner = OWNER) =>
      makeBot(config(owner, extra)).pipe(Effect.provide(layer)),
    host: makeHost((owner) => config(owner)).pipe(Effect.provide(layer)),
  };
};

export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
