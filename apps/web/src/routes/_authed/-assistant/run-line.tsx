import { AgentActivity, type AgentActivityItem, Button, MessageMarker } from "@folio/ui";
import { Bell, Brain, FileText, PencilLine, Wrench } from "@folio/ui/icons";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import type { LiveRun } from "@/lib/queries/assistant-thread";
import {
  callSubject,
  phrasesOf,
  type RunCall,
  type RunItem,
  runOutcome,
  selfStart,
  toolDisplay,
  toolParts,
  tracePreview,
  traceText,
} from "./run-view";

/** Taller than the activity list's default: a call's arguments and result take a few lines each. */
const RUN_DETAIL_MAX_HEIGHT = 384;

/** The activity list's own picture for a read is an image; a page reads better here. */
const ICONS = {
  read: FileText,
  write: PencilLine,
  run: Wrench,
  message: Bell,
  thinking: Brain,
  tool: Wrench,
} as const;

const iconOf = (name: string) => {
  const Icon = ICONS[toolDisplay(name).icon];
  return <Icon className="size-4" />;
};

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Translate = ReturnType<typeof useTranslations<"Bot">>;

const phraseOf = (t: Translate, name: string, count: number) =>
  t(`tool.${toolDisplay(name).phrase}`, { count, ...toolParts(name) });

/** One quiet line for what a run did; it opens on the calls, each with what it asked and got. */
export function RunLine({ run }: { run: RunItem }) {
  const t = useTranslations("Bot");
  const format = useFormatter();
  const parts: string[] = [];
  if (run.self)
    parts.push(
      t(`run.self.${selfStart(run.trigger)}`, {
        // When it ran, not when the wake-up was asked for.
        time: format.dateTime(run.endedAt, { hour: "numeric", minute: "2-digit" }),
      }),
    );
  for (const phrase of phrasesOf(run.calls))
    parts.push(t(`tool.${phrase.phrase}`, { count: phrase.count, ...toolParts(phrase.tool) }));
  const failed = run.calls.filter((call) => !call.ok).length;
  if (failed > 0) parts.push(t("run.failedCalls", { count: failed }));
  const outcome = runOutcome(run);
  if (outcome) parts.push(t(`run.outcome.${outcome}`));
  const summary = capitalized(parts.join(" · "));

  const items: AgentActivityItem[] = run.calls.flatMap((call, index) => callItems(t, call, index));
  // Only a run that sent nothing has its note shown: otherwise what it said is the message below.
  if (run.note && run.said === 0)
    items.push({
      id: "note",
      type: "text",
      content: <TraceBlock label={t("run.note")} text={run.note} />,
    });

  if (items.length === 0)
    return (
      <MessageMarker data-kind="run" data-self={run.self || undefined} className="text-xs">
        {summary}
      </MessageMarker>
    );
  return (
    <div data-kind="run" data-self={run.self || undefined} className="max-w-2xl px-1">
      <AgentActivity
        items={items}
        status="complete"
        defaultOpen={false}
        summary={summary}
        maxHeight={RUN_DETAIL_MAX_HEIGHT}
        className="text-muted-foreground text-xs"
      />
    </div>
  );
}

const callItems = (t: Translate, call: RunCall, index: number): AgentActivityItem[] => {
  const display = toolDisplay(call.name);
  const hasTrace = traceText(call.args) !== null || traceText(call.result) !== null;
  return [
    {
      id: `call-${index}`,
      type: "trace",
      kind: display.icon,
      icon: iconOf(call.name),
      label: capitalized(phraseOf(t, call.name, 1)),
      detail: call.ok ? undefined : t("run.didntWork"),
    },
    ...(hasTrace
      ? [
          {
            id: `call-${index}-io`,
            type: "text" as const,
            content: <CallDetail call={call} />,
          },
        ]
      : []),
  ];
};

/** A call in a plain line; what it asked and got, as kept, only behind "Details". */
function CallDetail({ call }: { call: RunCall }) {
  const t = useTranslations("Bot");
  const [open, setOpen] = useState(false);
  const subject = callSubject(call);
  const asked = traceText(call.args);
  const got = traceText(call.result);
  return (
    <div className="flex flex-col gap-2 pl-7" data-call={call.name}>
      {subject ? (
        <p className="break-words text-muted-foreground text-xs">
          <Sensitive className="max-w-full">{subject}</Sensitive>
        </p>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        className="self-start"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t("run.details")}
      </Button>
      {open ? (
        <>
          {asked ? <TraceBlock label={t("run.asked")} text={asked} /> : null}
          {got ? (
            <TraceBlock label={call.ok ? t("run.got") : t("run.didntWork")} text={got} />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** A kept argument or result; amounts in it are the owner's, so hide balances masks it. */
function TraceBlock({ label, text }: { label: string; text: string }) {
  const t = useTranslations("Bot");
  const [open, setOpen] = useState(false);
  const { shown, cut } = tracePreview(text);
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-xs">{label}</span>
      <pre className="whitespace-pre-wrap break-words rounded-xl bg-muted px-3 py-2 font-mono text-foreground/80 text-xs">
        <Sensitive className="max-w-full">{open ? text : shown}</Sensitive>
      </pre>
      {cut ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t("run.showLess") : t("run.showMore")}
        </Button>
      ) : null}
    </div>
  );
}

/** Room for the last few steps of a run going on; earlier ones glide up out of it. */
const LIVE_STEPS_MAX_HEIGHT = 84;

/** The run going on now: each step it has taken so far, the latest at the bottom. */
export function LiveRunLine({ run }: { run: LiveRun }) {
  const t = useTranslations("Bot");
  if (run.tools.length === 0) return null;
  const items: AgentActivityItem[] = run.tools.map((name, index) => ({
    id: `step-${index}`,
    type: "trace",
    kind: toolDisplay(name).icon,
    icon: iconOf(name),
    label: capitalized(phraseOf(t, name, 1)),
  }));
  return (
    <div data-kind="live-run" className="max-w-2xl px-1">
      <AgentActivity
        items={items}
        status="working"
        maxHeight={LIVE_STEPS_MAX_HEIGHT}
        className="text-muted-foreground text-xs"
      />
    </div>
  );
}
