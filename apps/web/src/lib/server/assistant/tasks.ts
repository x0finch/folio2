import { WAKE } from "@folio/bot";
import {
  MAX_REMOVALS_KEPT,
  OWNER_EDITS_NAMESPACE,
  pausedWake,
  REMOVALS_KEY,
  resumedWake,
  WATCHES_NAMESPACE,
  wakeId,
  wakeNow,
  watchView,
} from "@folio/bot/capabilities";
import { type AssistantEvent, Database, InvalidInput } from "@folio/db";
import { Clock, Effect } from "effect";
import { z } from "zod";
import { wakeCurrentAssistant } from "@/lib/server/runtime";
import { serverFn } from "@/lib/server/server-fn";
import { DEFAULT_TIME_ZONE } from "./readiness";
import { asHandlerFailure, readyAssistant } from "./state";
import { tasksView } from "./tasks-view";

// The owner's hand on what the assistant does by itself: every pending wake-up with its history,
// and run now, pause, resume and remove. Each change but "run now" is noted for the assistant's
// next run, which could not see it happen.

/** Enough runs to fill each task's history; older ones fall out of it. */
const RUNS_READ = 300;
const OWNER_REMOVED = "removed by you";

const EDIT_NOTE = { namespace: OWNER_EDITS_NAMESPACE, key: REMOVALS_KEY, keep: MAX_REMOVALS_KEPT };

export const handleGetTasks = serverFn("getTasks")(function* () {
  const store = (yield* Database).assistant;
  const [watching, wakes, runs, messages, settings] = yield* Effect.all([
    store.docs(WATCHES_NAMESPACE),
    store.events({ kind: WAKE }),
    store.runs(RUNS_READ),
    store.messages(),
    store.settings(),
  ]);
  // Times read in the zone the assistant keeps its schedule in, which may not be this browser's.
  return {
    tasks: tasksView({ wakes, runs, messages }),
    watches: watching.flatMap((doc) => {
      const view = watchView(doc.body);
      return view === undefined ? [] : [{ id: doc.key, ...view }];
    }),
    timeZone: settings.timeZone ?? DEFAULT_TIME_ZONE,
  };
});

export const TaskInput = z.object({ id: z.string().trim().min(1) });

/** The task's pending wake-up, unless its run holds it right now. */
const pendingTask = (id: string) =>
  Effect.gen(function* () {
    const pending = yield* (yield* Database).assistant.events({ status: "pending", kind: WAKE });
    const matching = pending.filter((event) => wakeId(event) === id);
    const scheduled = matching.find((event) => event.provenance !== "owner") ?? matching[0];
    if (scheduled === undefined)
      return yield* new InvalidInput({ what: "task", why: "not found", code: "notFound" });
    if (scheduled.claimedAt !== undefined)
      return yield* new InvalidInput({ what: "task", why: "it is running now", code: "running" });
    return scheduled;
  });

const ownersOnly = (event: AssistantEvent) =>
  event.payload !== null &&
  typeof event.payload === "object" &&
  (event.payload as { routine?: unknown }).routine === true
    ? Effect.fail(
        new InvalidInput({ what: "task", why: "the regular look around stays", code: "routine" }),
      )
    : Effect.void;

const change = (
  event: AssistantEvent,
  next: AssistantEvent,
  noted: "removed" | "paused" | "resumed",
) =>
  Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    yield* (yield* Database).assistant.putOwnEvents([next], EDIT_NOTE, [
      { at, text: event.text ?? "", task: wakeId(event), change: noted },
    ]);
  });

/** Runs the task once now, as its schedule would; a repeating one keeps its next time. */
export const handleRunTask = serverFn("runTask")(function* (data: z.infer<typeof TaskInput>) {
  const event = yield* pendingTask(data.id);
  const bot = yield* readyAssistant;
  const now = yield* Clock.currentTimeMillis;
  const copy = wakeNow(event, now);
  yield* bot.receive({
    id: copy.id,
    kind: WAKE,
    provenance: "owner",
    text: copy.text,
    payload: copy.payload,
    dueAt: now,
  });
  yield* wakeCurrentAssistant;
  return { id: data.id };
}, asHandlerFailure);

export const handlePauseTask = serverFn("pauseTask")(function* (data: z.infer<typeof TaskInput>) {
  const event = yield* pendingTask(data.id);
  yield* ownersOnly(event);
  yield* change(event, pausedWake(event), "paused");
  return { id: data.id };
});

export const handleResumeTask = serverFn("resumeTask")(function* (data: z.infer<typeof TaskInput>) {
  const event = yield* pendingTask(data.id);
  const { timeZone } = yield* (yield* Database).assistant.settings();
  const now = yield* Clock.currentTimeMillis;
  yield* change(event, resumedWake(event, now, timeZone ?? DEFAULT_TIME_ZONE), "resumed");
  return { id: data.id };
});

export const handleRemoveTask = serverFn("removeTask")(function* (data: z.infer<typeof TaskInput>) {
  const event = yield* pendingTask(data.id);
  yield* ownersOnly(event);
  yield* change(event, { ...event, status: "cancelled", reason: OWNER_REMOVED }, "removed");
  return { id: data.id };
});

/** The owner stops a watch; the next run is told, so it does not set the same one again. */
export const handleStopWatch = serverFn("stopWatch")(function* (data: z.infer<typeof TaskInput>) {
  const store = (yield* Database).assistant;
  yield* store.putOwnDoc(WATCHES_NAMESPACE, data.id, "", EDIT_NOTE);
  yield* store.removeInbox(data.id);
  return { id: data.id };
});
