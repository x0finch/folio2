import { Skeleton, Tabs, TabsList, TabsTrigger } from "@folio/ui";
import { ChatDots, FileText, ListChecks } from "@folio/ui/icons";
import { type ReactNode, Suspense } from "react";
import { useTranslations } from "use-intl";
import { DataTab } from "./data-tab";
import { TasksTab } from "./tasks-tab";

// The assistant's page is one thread with two more views beside it: what it is doing and has
// scheduled, and what it made. One switch, no side panel.

const ASSISTANT_VIEWS = ["chat", "tasks", "make"] as const;
export type AssistantView = (typeof ASSISTANT_VIEWS)[number];

const VIEW_ICONS: Record<AssistantView, ReactNode> = {
  chat: <ChatDots />,
  tasks: <ListChecks />,
  make: <FileText />,
};

export function ViewSwitch({
  view,
  onChange,
}: {
  view: AssistantView;
  onChange: (view: AssistantView) => void;
}) {
  const t = useTranslations("Assistant");
  return (
    <Tabs
      value={view}
      onValueChange={(next) => onChange(next as AssistantView)}
      variant="pill"
      className="self-center"
    >
      <TabsList aria-label={t("views.label")}>
        {ASSISTANT_VIEWS.map((id) => (
          <TabsTrigger key={id} value={id} icon={VIEW_ICONS[id]}>
            {t(`views.${id}`)}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function ViewSkeleton() {
  return (
    <div className="flex flex-col gap-4 pt-4">
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-12 w-full" />
    </div>
  );
}

/** The view beside the thread, fetched once opened. */
export function ViewBody({ view }: { view: Exclude<AssistantView, "chat"> }) {
  return (
    <div className="mx-auto w-full max-w-2xl min-h-0 flex-1 overflow-y-auto pb-8" data-view={view}>
      <Suspense fallback={<ViewSkeleton />}>
        {view === "tasks" ? <TasksTab /> : <DataTab />}
      </Suspense>
    </div>
  );
}
