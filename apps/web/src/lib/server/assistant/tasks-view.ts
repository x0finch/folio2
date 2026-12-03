import { describeTask, parseSkill, type TaskView, wakeId } from "@folio/bot/capabilities";
import type {
  AssistantDoc,
  AssistantEvent,
  AssistantMemory,
  AssistantMessage,
  AssistantRun,
} from "@folio/db";

// What the assistant does by itself, as the owner's Tasks tab shows it: each pending wake-up, and
// what each of its past runs sent or why it sent nothing. Pure, so it is tested without a database.

/** Past runs listed per task; older ones are in the assistant's own timeline. */
const TASK_HISTORY_MAX = 10;

type Outcome = "sent" | "held" | "silent" | "skipped" | "failed" | "cancelled";

interface TaskHistoryEntry {
  readonly at: number;
  /** Started by the owner's "run now", not by its schedule. */
  readonly byOwner: boolean;
  readonly outcome: Outcome;
  /** What reached the owner. */
  readonly sent: ReadonlyArray<string>;
  /** Why nothing was sent: the assistant's own note on the run, or why it never ran. */
  readonly why: string | null;
}

export interface TaskRow extends TaskView {
  readonly memoryText: string | null;
  readonly skillName: string | null;
  /** Newest first. */
  readonly history: ReadonlyArray<TaskHistoryEntry>;
}

const historyEntry = (
  event: AssistantEvent,
  run: AssistantRun | undefined,
  messages: ReadonlyArray<AssistantMessage>,
): TaskHistoryEntry => {
  const base = { at: run?.startedAt ?? event.dueAt, byOwner: event.provenance === "owner" };
  if (run === undefined)
    return {
      ...base,
      outcome: event.status === "cancelled" ? "cancelled" : "failed",
      sent: [],
      why: event.reason ?? null,
    };
  if (run.status === "skipped") return { ...base, outcome: "skipped", sent: [], why: run.summary };
  if (run.status !== "ok") return { ...base, outcome: "failed", sent: [], why: null };
  const own = messages.filter((message) => message.runId === run.id && message.system !== true);
  const reached = own.filter((message) => message.status !== "dropped");
  if (reached.length > 0)
    return { ...base, outcome: "sent", sent: reached.map((message) => message.text), why: null };
  const dropped = own.find((message) => message.status === "dropped");
  if (dropped !== undefined)
    return { ...base, outcome: "held", sent: [], why: dropped.reason ?? null };
  return { ...base, outcome: "silent", sent: [], why: run.summary };
};

/** The pending task each id names: the scheduled one over a "run now" copy still waiting. */
const pendingByTask = (events: ReadonlyArray<AssistantEvent>): Map<string, AssistantEvent> => {
  const tasks = new Map<string, AssistantEvent>();
  for (const event of events) {
    if (event.status !== "pending") continue;
    const id = wakeId(event);
    const known = tasks.get(id);
    if (known === undefined || known.provenance === "owner") tasks.set(id, event);
  }
  return tasks;
};

export const tasksView = (input: {
  /** Every wake-up, oldest first, as the store lists them. */
  readonly wakes: ReadonlyArray<AssistantEvent>;
  readonly runs: ReadonlyArray<AssistantRun>;
  readonly messages: ReadonlyArray<AssistantMessage>;
  readonly memories: ReadonlyArray<AssistantMemory>;
  /** The skill documents, by key. */
  readonly skills: ReadonlyArray<AssistantDoc>;
}): ReadonlyArray<TaskRow> => {
  const memoryText = new Map(input.memories.map((memory) => [memory.id, memory.text]));
  const skillName = new Map(
    input.skills.map((doc) => [doc.key, parseSkill(doc.body)?.name ?? doc.key]),
  );
  const runOf = new Map(input.runs.flatMap((run) => run.eventIds.map((id) => [id, run] as const)));
  const rows = [...pendingByTask(input.wakes).values()].map((event): TaskRow => {
    const task = describeTask(event);
    const past = input.wakes
      .filter((other) => other.status !== "pending" && wakeId(other) === task.id)
      .map((other) => historyEntry(other, runOf.get(other.id), input.messages))
      .toSorted((a, b) => b.at - a.at)
      .slice(0, TASK_HISTORY_MAX);
    return {
      ...task,
      memoryText: task.memory === null ? null : (memoryText.get(task.memory) ?? null),
      skillName: task.skill === null ? null : (skillName.get(task.skill) ?? null),
      history: past,
    };
  });
  // The owner's own tasks first, soonest first; the system's look around last.
  return rows.toSorted(
    (a, b) =>
      Number(a.routine) - Number(b.routine) ||
      Number(a.paused) - Number(b.paused) ||
      (a.nextAt ?? 0) - (b.nextAt ?? 0),
  );
};
