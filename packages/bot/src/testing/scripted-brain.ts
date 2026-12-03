import { Effect, Layer } from "effect";
import {
  Brain,
  type BrainError,
  type BrainInput,
  type BrainResult,
  type ChoreInput,
  type ChoreResult,
} from "../ports";
import { ZERO_USAGE } from "../types";

/** One scripted run: it may call the tools it was given, like a model would, then answer. */
export type Script = (input: BrainInput) => Effect.Effect<BrainResult, BrainError>;

/** How the scripted chore model answers; `undefined` is an owner with no chore model. */
export type ChoreScript = (input: ChoreInput) => ChoreResult | undefined;

export interface ScriptedBrain {
  readonly service: Brain["Service"];
  /** Queues scripts; each run takes the next one. A run with no script left stays silent. */
  readonly script: (...scripts: ReadonlyArray<Script>) => void;
  /** What every run was given, in order: the proof of what the bot recalled. */
  readonly inputs: ReadonlyArray<BrainInput>;
  /** Sets how chores are answered from now on; by default there is no chore model. */
  readonly choreWith: (answer: ChoreScript) => void;
  /** Every chore asked of it, in order. */
  readonly chores: ReadonlyArray<ChoreInput>;
}

/** A run that says nothing and leaves the summary to the kernel. */
export const SILENT: BrainResult = { usage: ZERO_USAGE, summary: "" };

export const say =
  (text: string, summary = "", usage = ZERO_USAGE): Script =>
  () =>
    Effect.succeed({ text, usage, summary });

/** Calls one tool by name and returns what it returned; a tool the run was not given fails. */
export const callTool = (input: BrainInput, name: string, args: unknown = {}) => {
  const tool = input.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) return Effect.succeed({ missing: name } as const);
  return tool
    .execute(args)
    .pipe(Effect.catch((error) => Effect.succeed({ failed: error.message } as const)));
};

/** A brain with no model: tests script what it does, run by run. */
export const makeScriptedBrain = (): ScriptedBrain => {
  const queue: Array<Script> = [];
  const inputs: Array<BrainInput> = [];
  const chores: Array<ChoreInput> = [];
  let answer: ChoreScript = () => undefined;
  return {
    inputs,
    chores,
    script: (...scripts) => {
      queue.push(...scripts);
    },
    choreWith: (next) => {
      answer = next;
    },
    service: Brain.of({
      run: (input) =>
        Effect.suspend(() => {
          inputs.push(input);
          const next = queue.shift();
          return next === undefined ? Effect.succeed(SILENT) : next(input);
        }),
      chore: (input) =>
        Effect.sync(() => {
          chores.push(input);
          return answer(input);
        }),
    }),
  };
};

export const scriptedBrainLayer = (brain: ScriptedBrain) => Layer.succeed(Brain, brain.service);
