import { Deferred, type Duration, Effect, Schedule } from "effect";
import { type Bot, type BotConfig, makeBotWith } from "./bot";
import { BotStore, Brain, type StoreError, Transport } from "./ports";

const TICK_CONCURRENCY = 4;

export interface BotHost {
  /** The owner's bot, created on first use and recovered from whatever a stopped process left. */
  readonly bot: (owner: string) => Effect.Effect<Bot, StoreError>;
  /** One pass over every bot that has data: run what is due, deliver what is due. */
  readonly tick: Effect.Effect<void, StoreError>;
  /** Ticks forever. One bot failing never stops the others. */
  readonly run: (every: Duration.Input) => Effect.Effect<never>;
}

/** Keeps many bots in one process, one per owner, each with its own lock and state. */
export const makeHost = (
  configFor: (owner: string) => BotConfig,
): Effect.Effect<BotHost, never, BotStore | Brain | Transport> =>
  Effect.gen(function* () {
    const store = yield* BotStore;
    const brain = yield* Brain;
    const transport = yield* Transport;
    const make = makeBotWith({ store, brain, transport });
    const bots = new Map<string, Bot>();
    // Two callers asking for the same new owner share one creation: two bots would hold two locks.
    const creating = new Map<string, Deferred.Deferred<Bot, StoreError>>();

    const bot: BotHost["bot"] = (owner) =>
      Effect.suspend(() => {
        const known = bots.get(owner);
        if (known !== undefined) return Effect.succeed(known);
        const pending = creating.get(owner);
        if (pending !== undefined) return Deferred.await(pending);
        const created = Deferred.makeUnsafe<Bot, StoreError>();
        creating.set(owner, created);
        return Effect.gen(function* () {
          const one = yield* make(configFor(owner));
          yield* one.recover;
          bots.set(owner, one);
          return one;
        }).pipe(
          Effect.onExit((exit) => {
            creating.delete(owner);
            return Deferred.done(created, exit);
          }),
        );
      });

    const tick: BotHost["tick"] = Effect.gen(function* () {
      const owners = new Set([...(yield* store.owners), ...bots.keys()]);
      yield* Effect.forEach(
        owners,
        (owner) =>
          Effect.flatMap(bot(owner), (one) => one.drain).pipe(
            Effect.catch((error) =>
              Effect.logWarning("bot tick failed").pipe(
                Effect.annotateLogs({ owner, error: error.message }),
              ),
            ),
          ),
        { concurrency: TICK_CONCURRENCY, discard: true },
      );
    });

    return {
      bot,
      tick,
      run: (every) =>
        tick.pipe(
          Effect.catch((error) =>
            Effect.logWarning("bot host tick failed").pipe(
              Effect.annotateLogs({ error: error.message }),
            ),
          ),
          Effect.repeat(Schedule.spaced(every)),
          Effect.flatMap(() => Effect.never),
        ),
    };
  });
