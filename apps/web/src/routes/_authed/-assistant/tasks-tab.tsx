import { cn, toast, useHoverCapable } from "@folio/ui";
import { ChevronDown, Pause, Play, PlayCircle, Trash2 } from "@folio/ui/icons";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type TaskItem, type TaskRun, tasksQuery, type WatchItem } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { pauseTask, removeTask, resumeTask, runTask, stopWatch } from "@/lib/server/assistant";
import { ICON_BUTTON } from "./sheet-styles";
import { type RepeatShape, repeatShape, weekdayInstant } from "./task-repeat";

// What the assistant will do by itself, and the owner's hand on it: each pending wake-up with its
// next time in the zone the assistant keeps, how it repeats, the skill it follows, and its past runs.

const TASK_BUTTON = cn(ICON_BUTTON, "disabled:opacity-50");

/** How long the list keeps polling after a "run now", for that run's result to show. */
const AFTER_RUN_POLL_MS = 30_000;

type Action = "run" | "pause" | "resume" | "remove" | "stopWatch";
const pressTask = (action: Action, id: string) => {
  const data = { id };
  switch (action) {
    case "run":
      return runTask({ data });
    case "pause":
      return pauseTask({ data });
    case "resume":
      return resumeTask({ data });
    case "remove":
      return removeTask({ data });
    case "stopWatch":
      return stopWatch({ data });
  }
};

export function TasksTab() {
  const t = useTranslations("Assistant.tasks");
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  const [pollUntil, setPollUntil] = useState(0);
  const { data } = useSuspenseQuery(tasksQuery(pollUntil));
  const act = useMutation({
    mutationFn: ({ action, id }: { action: Action; id: string }) => pressTask(action, id),
    onSuccess: (_, { action }) => {
      if (action !== "run") return;
      toast.success(t("queued"));
      setPollUntil(Date.now() + AFTER_RUN_POLL_MS);
    },
    onError: (error) => toast.error(errorText(error, t("failed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.tasks"),
  });
  const busy = (id: string) => act.isPending && act.variables?.id === id;

  const own = data.tasks.filter((task) => !task.routine);
  const lookAround = data.tasks.find((task) => task.routine);
  return (
    <div className="flex flex-col gap-4 pt-4">
      {own.length === 0 && data.watches.length === 0 ? (
        <p className="py-8 text-center text-muted-foreground text-sm">{t("empty")}</p>
      ) : (
        <ul className="flex flex-col">
          {own.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              timeZone={data.timeZone}
              busy={busy(task.id)}
              onAction={(action) => act.mutate({ action, id: task.id })}
            />
          ))}
        </ul>
      )}
      {data.watches.length > 0 ? (
        <section data-slot="watches">
          <h3 className="text-muted-foreground text-xs">{t("watching")}</h3>
          <ul className="flex flex-col">
            {data.watches.map((watch) => (
              <WatchRow
                key={watch.id}
                watch={watch}
                busy={busy(watch.id)}
                onStop={() => act.mutate({ action: "stopWatch", id: watch.id })}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {lookAround ? <LookAround task={lookAround} timeZone={data.timeZone} /> : null}
    </div>
  );
}

function useWhen(timeZone: string) {
  const format = useFormatter();
  return (at: number) =>
    format.dateTime(at, {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      // Matches the rule's own HH:MM beside it.
      hourCycle: "h23",
    });
}

function useRepeatText(timeZone: string) {
  const t = useTranslations("Assistant.tasks");
  const format = useFormatter();
  const words = (shape: RepeatShape): string => {
    switch (shape.kind) {
      case "once":
        return t("once");
      case "everyMinutes":
      case "everyHours":
      case "everyDays":
        return t(shape.kind, { count: shape.count });
      case "monthly":
        return t("monthly", { day: shape.day, time: shape.time });
      case "weekly":
        return t("weekly", {
          days: format.list(
            shape.days.map((day) =>
              format.dateTime(weekdayInstant(day), { weekday: "short", timeZone: "UTC" }),
            ),
            { type: "unit", style: "narrow" },
          ),
          time: shape.time,
        });
      case "daily":
        return t("daily", { time: shape.time });
    }
  };
  return (repeats: TaskItem["repeats"]): string => {
    const rule = words(repeatShape(repeats));
    if (repeats?.until === undefined) return rule;
    return t("until", {
      rule,
      date: format.dateTime(repeats.until, { timeZone, month: "short", day: "numeric" }),
    });
  };
}

function WatchRow({
  watch,
  busy,
  onStop,
}: {
  watch: WatchItem;
  busy: boolean;
  onStop: () => void;
}) {
  const t = useTranslations("Assistant.tasks");
  const hoverCapable = useHoverCapable();
  const meta = [
    watch.called ? t("watchCalled") : t("watchEvery", { count: watch.everyMinutes }),
    ...(watch.only.length === 0 ? [] : [t("watchOnly", { terms: watch.only.join(" / ") })]),
  ];
  return (
    <li className="group flex items-start gap-3 py-3" data-watch={watch.id}>
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm">
          <span className="mr-2 font-mono text-muted-foreground text-xs">{watch.id}</span>
          <Sensitive className="max-w-full">{watch.note}</Sensitive>
        </p>
        {watch.called ? null : (
          <p className="mt-1 break-all text-muted-foreground text-xs">{watch.url}</p>
        )}
        <p className="mt-1 text-muted-foreground text-xs">{meta.join(" · ")}</p>
        {watch.paused === null ? null : (
          <p className="mt-1 text-xs">{t("watchPaused", { reason: watch.paused })}</p>
        )}
      </div>
      {/* Shown by intent: on hover or focus where there is a pointer, always on touch. */}
      <div
        className={cn(
          "flex shrink-0 gap-1 transition-opacity",
          hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
        )}
      >
        <button
          type="button"
          aria-label={t("stopWatching")}
          title={t("stopWatching")}
          onClick={onStop}
          disabled={busy}
          className={TASK_BUTTON}
        >
          <Trash2 />
        </button>
      </div>
    </li>
  );
}

function TaskRow({
  task,
  timeZone,
  busy,
  onAction,
}: {
  task: TaskItem;
  timeZone: string;
  busy: boolean;
  onAction: (action: Action) => void;
}) {
  const t = useTranslations("Assistant.tasks");
  const hoverCapable = useHoverCapable();
  const when = useWhen(timeZone);
  const repeatText = useRepeatText(timeZone);
  const meta = [
    task.nextAt === null ? t("paused") : t("next", { time: when(task.nextAt) }),
    repeatText(task.repeats),
    ...(task.channel === null ? [] : [t("deliversTo", { channel: task.channel })]),
  ];
  return (
    <li className="group flex flex-col gap-2 py-3" data-task={task.id}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm">
            <span className="mr-2 font-mono text-muted-foreground text-xs">{task.id}</span>
            <Sensitive className="max-w-full">{task.note}</Sensitive>
          </p>
          <p
            className={cn(
              "mt-1 text-xs",
              task.paused ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {meta.join(" · ")}
          </p>
          {task.skill !== null ? (
            <p className="mt-1 text-muted-foreground text-xs">
              {t.rich("follows", {
                skill: () => <Sensitive className="max-w-full">{task.skill}</Sensitive>,
              })}
            </p>
          ) : null}
        </div>
        {/* Shown by intent: on hover or focus where there is a pointer, always on touch. */}
        <div
          className={cn(
            "flex shrink-0 gap-1 transition-opacity",
            hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={t("runNow")}
            title={t("runNow")}
            onClick={() => onAction("run")}
            disabled={busy}
            className={TASK_BUTTON}
          >
            <Play />
          </button>
          {task.paused ? (
            <button
              type="button"
              aria-label={t("resume")}
              title={t("resume")}
              onClick={() => onAction("resume")}
              disabled={busy}
              className={TASK_BUTTON}
            >
              <PlayCircle />
            </button>
          ) : (
            <button
              type="button"
              aria-label={t("pause")}
              title={t("pause")}
              onClick={() => onAction("pause")}
              disabled={busy}
              className={TASK_BUTTON}
            >
              <Pause />
            </button>
          )}
          <button
            type="button"
            aria-label={t("remove")}
            title={t("remove")}
            onClick={() => onAction("remove")}
            disabled={busy}
            className={TASK_BUTTON}
          >
            <Trash2 />
          </button>
        </div>
      </div>
      <History runs={task.history} timeZone={timeZone} />
    </li>
  );
}

function History({ runs, timeZone }: { runs: TaskItem["history"]; timeZone: string }) {
  const t = useTranslations("Assistant.tasks");
  const [open, setOpen] = useState(false);
  if (runs.length === 0) return <p className="text-muted-foreground text-xs">{t("noHistory")}</p>;
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-fit items-center gap-1 rounded-full text-muted-foreground text-xs outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t("history", { count: runs.length })}
        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <ol className="flex flex-col gap-2 border-border border-l pl-3">
          {runs.map((run) => (
            <HistoryEntry key={`${run.at}-${run.outcome}`} run={run} timeZone={timeZone} />
          ))}
        </ol>
      ) : null}
    </div>
  );
}

function HistoryEntry({ run, timeZone }: { run: TaskRun; timeZone: string }) {
  const t = useTranslations("Assistant.tasks");
  const when = useWhen(timeZone);
  const head = [when(run.at), t(`outcome.${run.outcome}`), run.byOwner ? t("byOwner") : null]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <li className="flex flex-col gap-1 text-xs">
      <span className={run.outcome === "sent" ? "text-foreground" : "text-muted-foreground"}>
        {head}
      </span>
      {run.sent.map((text) => (
        <p key={text} className="whitespace-pre-wrap break-words text-foreground">
          <Sensitive className="max-w-full">{text}</Sensitive>
        </p>
      ))}
      {run.why !== null && run.why !== "" ? (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">
          <Sensitive className="max-w-full">{run.why}</Sensitive>
        </p>
      ) : null}
    </li>
  );
}

function LookAround({ task, timeZone }: { task: TaskItem; timeZone: string }) {
  const t = useTranslations("Assistant.tasks");
  const when = useWhen(timeZone);
  return (
    <div className="flex flex-col gap-2 border-border border-t pt-4" data-task={task.id}>
      <p className="text-sm">{t("lookAround")}</p>
      <p className="text-muted-foreground text-xs">
        {task.nextAt === null ? t("paused") : t("next", { time: when(task.nextAt) })}
        {" · "}
        {t("lookAroundNote")}
      </p>
      <History runs={task.history} timeZone={timeZone} />
    </div>
  );
}
