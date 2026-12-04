import {
  BottomSheet,
  Drawer,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useMediaQuery,
} from "@folio/ui";
import { type ReactNode, Suspense, useState } from "react";
import { useTranslations } from "use-intl";
import { DataTab } from "./data-tab";
import { FolderTab } from "./folder-tab";
import { PinsTab } from "./pins-tab";
import { TasksTab } from "./tasks-tab";

// What the assistant keeps, in one panel with a tab for each kind: its memory and skills as plain
// files, its tasks, its data, and what it pinned.

const TABS = ["memory", "skills", "tasks", "data", "pins"] as const;
type Tab = (typeof TABS)[number];

export function AssistantPanel({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("Assistant");
  const isDesktop = useMediaQuery("(min-width: 640px)");
  // The phone sheet carries the title itself.
  const body = open ? <PanelBody heading={isDesktop} /> : null;
  if (isDesktop)
    return (
      <Drawer
        open={open}
        onOpenChange={onOpenChange}
        side="right"
        ariaLabel={t("panel")}
        className="w-full overflow-y-auto p-6 sm:max-w-lg"
      >
        {body}
      </Drawer>
    );
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} snapPoints={[0.92]} title={t("panel")}>
      {body}
    </BottomSheet>
  );
}

function TabSkeleton() {
  return (
    <div className="flex flex-col gap-4 pt-4">
      <Skeleton className="h-8 w-28 self-end rounded-full" />
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-12 w-full" />
    </div>
  );
}

export function PanelBody({ heading = true }: { heading?: boolean }) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const [tab, setTab] = useState<Tab>("memory");
  const labels: Record<Tab, string> = {
    memory: t("panelTabs.memory"),
    skills: t("panelTabs.skills"),
    tasks: t("tasks.tab"),
    data: t("dataTab"),
    pins: tb("pins.tab"),
  };
  const contents: Record<Tab, () => ReactNode> = {
    memory: () => <FolderTab folder="memory/" empty={t("memoryEmpty")} />,
    skills: () => <FolderTab folder="skills/" empty={t("skillsEmpty")} />,
    tasks: () => <TasksTab />,
    data: () => <DataTab />,
    pins: () => <PinsTab />,
  };
  return (
    <div className="flex flex-col gap-6">
      {heading ? <h2 className="font-semibold text-lg">{t("panel")}</h2> : null}
      {/* The strip stays outside every Suspense, so the tab clicked is marked at once. */}
      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next as Tab)}
        variant="pill"
        className="min-w-0 max-w-full"
      >
        <TabsList className="bg-transparent p-0" wrapperClassName="min-w-0 max-w-full">
          {TABS.map((id) => (
            <TabsTrigger key={id} value={id}>
              {labels[id]}
            </TabsTrigger>
          ))}
        </TabsList>
        {TABS.map((id) => (
          <TabsContent key={id} value={id}>
            {/* Fetched once opened. */}
            {tab === id ? <Suspense fallback={<TabSkeleton />}>{contents[id]()}</Suspense> : null}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
