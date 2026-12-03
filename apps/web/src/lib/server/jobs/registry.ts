import { Result } from "effect";
import { dailyPricesJob } from "@/lib/server/prices/daily";
import { pricesJob } from "@/lib/server/prices/job";
import { pruneNotesJob } from "@/lib/server/sync/note-retention";
import { refIndexJob } from "@/lib/server/sync/ref-index";
import { catalogueJob, defiLogosJob, fxJob, platformsJob } from "@/lib/server/sync/reference";
import { legacySyncAccountJob, syncFollowUpJob, syncRoundJob } from "@/lib/server/sync/round-job";
import type { AnyJobDefinition, BoundJob, JobOf } from "./define";

/** Every job kind the worker runs. A stored body whose kind is not here is dropped. */
export const JOBS = [
  syncRoundJob,
  legacySyncAccountJob,
  syncFollowUpJob,
  pricesJob,
  dailyPricesJob,
  fxJob,
  platformsJob,
  catalogueJob,
  defiLogosJob,
  pruneNotesJob,
  refIndexJob,
] as const;

export type Job = JobOf<(typeof JOBS)[number]>;

const byKind: ReadonlyMap<unknown, AnyJobDefinition> = new Map(JOBS.map((job) => [job.kind, job]));

const definitionOf = (body: unknown): Result.Result<AnyJobDefinition, string> => {
  if (typeof body !== "object" || body === null) return Result.fail("<root>: not an object");
  const definition = byKind.get((body as { kind?: unknown }).kind);
  return definition ? Result.succeed(definition) : Result.fail("kind: unknown job kind");
};

/** Errors carry paths and issue kinds only, never values: bodies hold ids we must not log. */
export const decodeJob = (body: unknown): Result.Result<Job, string> =>
  Result.flatMap(definitionOf(body), (definition) => definition.decode(body)) as Result.Result<
    Job,
    string
  >;

const parse = (body: string): Result.Result<unknown, string> => {
  try {
    return Result.succeed(JSON.parse(body));
  } catch {
    return Result.fail("<root>: not JSON");
  }
};

/** A stored body bound to its definition, or why it can't run (retrying can't help that). */
export const resolveJob = (body: string): Result.Result<BoundJob, string> =>
  Result.flatMap(parse(body), (parsed) =>
    Result.flatMap(definitionOf(parsed), (definition) =>
      Result.map(definition.decode(parsed), (payload) => definition.bind(payload)),
    ),
  );
