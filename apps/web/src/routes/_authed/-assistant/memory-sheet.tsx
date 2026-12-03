import {
  BottomSheet,
  Button,
  cn,
  Drawer,
  Input,
  MorphingModal,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
  useHoverCapable,
  useMediaQuery,
} from "@folio/ui";
import { Pencil, Plus, Search, Trash2 } from "@folio/ui/icons";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Suspense, useDeferredValue, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Portal } from "@/components/portal";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import {
  type MemoryFilter,
  type MemoryItem,
  type MemorySource,
  memoryQuery,
} from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import {
  addMemory,
  clearMemories,
  deleteMemory,
  setGoals,
  setProfile,
  updateMemory,
} from "@/lib/server/assistant";
import { DataTab } from "./data-tab";
import { dateInputValue, defaultEndDate, endOfLocalDay } from "./memory-view";
import { PinsTab } from "./pins-tab";
import { ICON_BUTTON, TEXTAREA_CLASS } from "./sheet-styles";
import { SkillsTab } from "./skills-tab";
import { TasksTab } from "./tasks-tab";

// What the assistant keeps about its owner, and the owner's hand on it: every memory, searchable and
// editable, plus the goals and the assistant's picture of them as plain text.

const IMPORTANCE_LEVELS = ["1", "2", "3", "4", "5"] as const;
type Level = (typeof IMPORTANCE_LEVELS)[number];
const DEFAULT_IMPORTANCE = "3";
const SOURCES: ReadonlyArray<MemorySource> = ["owner", "bot", "manual"];
const ALL_FILTER: MemoryFilter = { query: "", source: "all", durability: "all" };

type Tab = "memories" | "goals" | "profile" | "skills" | "tasks" | "data" | "pins";

export function MemorySheet({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("Assistant");
  const isDesktop = useMediaQuery("(min-width: 640px)");
  // The phone sheet carries the title itself.
  const body = open ? (
    <Suspense fallback={<MemorySkeleton />}>
      <MemoryBody heading={isDesktop} />
    </Suspense>
  ) : null;
  if (isDesktop)
    return (
      <Drawer
        open={open}
        onOpenChange={onOpenChange}
        side="right"
        ariaLabel={t("memory")}
        className="w-full overflow-y-auto p-6 sm:max-w-lg"
      >
        {body}
      </Drawer>
    );
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} snapPoints={[0.92]} title={t("memory")}>
      {body}
    </BottomSheet>
  );
}

function MemorySkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-8 w-40" />
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}

export function MemoryBody({ heading = true }: { heading?: boolean }) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const [tab, setTab] = useState<Tab>("memories");
  // Typing keeps the last list on screen until the new one arrives.
  const [filter, setFilter] = useState<MemoryFilter>(ALL_FILTER);
  const shown = useDeferredValue(filter);
  const { data } = useSuspenseQuery(memoryQuery(shown));
  return (
    <div className="flex flex-col gap-6">
      {heading ? <h2 className="font-semibold text-lg">{t("memory")}</h2> : null}
      {/* Six tabs outgrow a phone's width: the strip scrolls in place, with arrows and fades. */}
      <Tabs
        value={tab}
        onValueChange={(next) => setTab(next as Tab)}
        variant="pill"
        className="min-w-0 max-w-full"
      >
        <TabsList className="bg-transparent p-0" wrapperClassName="min-w-0 max-w-full">
          <TabsTrigger value="memories">{t("memoryTabs.memories")}</TabsTrigger>
          <TabsTrigger value="goals">{t("memoryTabs.goals")}</TabsTrigger>
          <TabsTrigger value="profile">{t("memoryTabs.profile")}</TabsTrigger>
          <TabsTrigger value="skills">{t("skillsTab")}</TabsTrigger>
          <TabsTrigger value="tasks">{t("tasks.tab")}</TabsTrigger>
          <TabsTrigger value="data">{t("dataTab")}</TabsTrigger>
          <TabsTrigger value="pins">{tb("pins.tab")}</TabsTrigger>
        </TabsList>
        <TabsContent value="memories">
          <Memories
            memories={data.memories}
            total={data.total}
            filter={filter}
            onFilter={setFilter}
          />
        </TabsContent>
        <TabsContent value="goals">
          <TextDoc
            text={data.goals}
            empty={t("goalsEmpty")}
            placeholder={t("goalsPlaceholder")}
            save={(text) => setGoals({ data: { text } })}
          />
        </TabsContent>
        <TabsContent value="profile">
          <TextDoc
            text={data.profile}
            empty={t("profileEmpty")}
            placeholder={t("profilePlaceholder")}
            save={(text) => setProfile({ data: { text } })}
          />
        </TabsContent>
        <TabsContent value="skills">
          {tab === "skills" ? (
            <Suspense fallback={<MemorySkeleton />}>
              <SkillsTab />
            </Suspense>
          ) : null}
        </TabsContent>
        <TabsContent value="tasks">
          {/* Fetched once opened: most visits to the sheet are for the memories. */}
          {tab === "tasks" ? (
            <Suspense fallback={<MemorySkeleton />}>
              <TasksTab />
            </Suspense>
          ) : null}
        </TabsContent>
        <TabsContent value="data">
          {tab === "data" ? (
            <Suspense fallback={<MemorySkeleton />}>
              <DataTab />
            </Suspense>
          ) : null}
        </TabsContent>
        <TabsContent value="pins">
          {tab === "pins" ? (
            <Suspense fallback={<MemorySkeleton />}>
              <PinsTab />
            </Suspense>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function useMemoryWrite<V>(write: (vars: V) => Promise<unknown>, onDone?: () => void) {
  const t = useTranslations("Assistant");
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  return useMutation({
    mutationFn: write,
    onSuccess: () => onDone?.(),
    onError: (error) => toast.error(errorText(error, t("memorySaveFailed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.memory"),
  });
}

function Memories({
  memories,
  total,
  filter,
  onFilter,
}: {
  memories: ReadonlyArray<MemoryItem>;
  total: number;
  filter: MemoryFilter;
  onFilter: (filter: MemoryFilter) => void;
}) {
  const t = useTranslations("Assistant");
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const remove = useMemoryWrite((id: string) => deleteMemory({ data: { id } }));
  const clear = useMemoryWrite(
    () => clearMemories(),
    () => setConfirmClear(false),
  );
  const filtered =
    filter.query.trim() !== "" || filter.source !== "all" || filter.durability !== "all";

  return (
    <div className="flex flex-col gap-4 pt-4">
      <Input
        type="search"
        value={filter.query}
        onChange={(query) => onFilter({ ...filter, query })}
        placeholder={t("memorySearch")}
        aria-label={t("memorySearch")}
        leftIcon={<Search />}
      />
      <div className="flex items-center gap-2">
        <Select
          value={filter.source}
          onValueChange={(source) =>
            onFilter({ ...filter, source: source as MemoryFilter["source"] })
          }
          className="min-w-0 flex-1"
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("memorySourceAll")}</SelectItem>
            {SOURCES.map((source) => (
              <SelectItem key={source} value={source}>
                {t(`memorySource.${source}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={filter.durability}
          onValueChange={(durability) =>
            onFilter({ ...filter, durability: durability as MemoryFilter["durability"] })
          }
          className="min-w-0 flex-1"
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("memoryDurationAll")}</SelectItem>
            <SelectItem value="permanent">{t("memoryDuration.permanent")}</SelectItem>
            <SelectItem value="temporary">{t("memoryDuration.temporary")}</SelectItem>
          </SelectContent>
        </Select>
        <button
          type="button"
          aria-label={t("addMemory")}
          onClick={() => setEditing("new")}
          className={ICON_BUTTON}
        >
          <Plus />
        </button>
      </div>

      {editing === "new" ? <MemoryEditor onDone={() => setEditing(null)} /> : null}

      {memories.length === 0 ? (
        <p className="py-8 text-center text-muted-foreground text-sm">
          {filtered ? t("memoryNoMatch") : t("memoryEmpty")}
        </p>
      ) : (
        <ul className="flex flex-col">
          {memories.map((memory) =>
            editing === memory.id ? (
              <li key={memory.id} className="py-3">
                <MemoryEditor memory={memory} onDone={() => setEditing(null)} />
              </li>
            ) : (
              <MemoryRow
                key={memory.id}
                memory={memory}
                onEdit={() => setEditing(memory.id)}
                onDelete={() => remove.mutate(memory.id)}
                deleting={remove.isPending && remove.variables === memory.id}
              />
            ),
          )}
        </ul>
      )}

      {total > 0 ? (
        <div className="flex items-center justify-between text-muted-foreground text-xs">
          <span>{t("memoryCount", { count: total })}</span>
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            onClick={() => setConfirmClear(true)}
          >
            {t("clearMemories")}
          </Button>
        </div>
      ) : null}

      <ConfirmClear
        open={confirmClear}
        count={total}
        pending={clear.isPending}
        onClose={() => setConfirmClear(false)}
        onConfirm={() => clear.mutate(undefined)}
      />
    </div>
  );
}

function MemoryRow({
  memory,
  onEdit,
  onDelete,
  deleting,
}: {
  memory: MemoryItem;
  onEdit: () => void;
  onDelete: () => void;
  deleting: boolean;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const hoverCapable = useHoverCapable();
  const meta = [
    t(`memorySource.${memory.source}`),
    t("memoryImportanceIs", {
      level: t(`memoryImportanceLevel.${String(memory.importance) as Level}`),
    }),
    memory.expiresAt === null
      ? t("memoryDuration.permanent")
      : t("memoryUntil", {
          date: format.dateTime(memory.expiresAt, { month: "short", day: "numeric" }),
        }),
  ];
  return (
    <li className="group flex items-start gap-3 py-3" data-memory={memory.id}>
      <div className="min-w-0 flex-1">
        <p className="whitespace-pre-wrap break-words text-sm">
          <Sensitive className="max-w-full">{memory.text}</Sensitive>
        </p>
        <p className="mt-1 text-muted-foreground text-xs">{meta.join(" · ")}</p>
      </div>
      {/* Shown by intent: on hover or focus where there is a pointer, always on touch. */}
      <div
        className={cn(
          "flex shrink-0 gap-1 transition-opacity",
          hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
        )}
      >
        <button type="button" aria-label={t("editMemory")} onClick={onEdit} className={ICON_BUTTON}>
          <Pencil />
        </button>
        <button
          type="button"
          aria-label={t("deleteMemory")}
          onClick={onDelete}
          disabled={deleting}
          className={ICON_BUTTON}
        >
          <Trash2 />
        </button>
      </div>
    </li>
  );
}

function MemoryEditor({ memory, onDone }: { memory?: MemoryItem; onDone: () => void }) {
  const t = useTranslations("Assistant");
  const tc = useTranslations("Common");
  const [text, setText] = useState(memory?.text ?? "");
  const [importance, setImportance] = useState(String(memory?.importance ?? DEFAULT_IMPORTANCE));
  const [temporary, setTemporary] = useState(memory ? memory.expiresAt !== null : false);
  const [endDate, setEndDate] = useState(
    memory?.expiresAt != null ? dateInputValue(memory.expiresAt) : defaultEndDate(Date.now()),
  );
  const save = useMemoryWrite(
    (data: { text: string; importance: number; expiresAt: number | null }) =>
      memory ? updateMemory({ data: { ...data, id: memory.id } }) : addMemory({ data }),
    onDone,
  );
  const expiresAt = temporary ? endOfLocalDay(endDate) : null;
  const ready = text.trim() !== "" && (!temporary || expiresAt !== null);

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) save.mutate({ text: text.trim(), importance: Number(importance), expiresAt });
      }}
    >
      <textarea
        aria-label={t("memoryText")}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={t("memoryPlaceholder")}
        className={TEXTAREA_CLASS}
        // biome-ignore lint/a11y/noAutofocus: the owner just asked to write this memory
        autoFocus
      />
      <div className="flex items-center gap-2">
        <Select value={importance} onValueChange={setImportance} className="min-w-0 flex-1">
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {IMPORTANCE_LEVELS.map((level) => (
              <SelectItem key={level} value={level}>
                {t("memoryImportanceIs", { level: t(`memoryImportanceLevel.${level}`) })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={temporary ? "temporary" : "permanent"}
          onValueChange={(value) => setTemporary(value === "temporary")}
          className="min-w-0 flex-1"
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="permanent">{t("memoryDuration.permanent")}</SelectItem>
            <SelectItem value="temporary">{t("memoryDuration.temporary")}</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {temporary ? (
        <Input
          type="date"
          value={endDate}
          onChange={setEndDate}
          aria-label={t("memoryEndDate")}
          min={dateInputValue(Date.now())}
        />
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone} disabled={save.isPending}>
          {tc("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={!ready || save.isPending}>
          {tc("save")}
        </Button>
      </div>
    </form>
  );
}

function TextDoc({
  text,
  empty,
  placeholder,
  save: write,
}: {
  text: string;
  empty: string;
  placeholder: string;
  save: (text: string) => Promise<unknown>;
}) {
  const tc = useTranslations("Common");
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMemoryWrite(write, () => setDraft(null));

  if (draft !== null)
    return (
      <form
        className="flex flex-col gap-3 pt-4"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate(draft.trim());
        }}
      >
        <textarea
          aria-label={placeholder}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={placeholder}
          className={TEXTAREA_CLASS}
          // biome-ignore lint/a11y/noAutofocus: the owner just asked to edit this text
          autoFocus
        />
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setDraft(null)}
            disabled={save.isPending}
          >
            {tc("cancel")}
          </Button>
          <Button type="submit" size="sm" disabled={save.isPending}>
            {tc("save")}
          </Button>
        </div>
      </form>
    );

  return (
    <div className="flex flex-col gap-4 pt-4">
      {text === "" ? (
        <p className="text-muted-foreground text-sm">{empty}</p>
      ) : (
        <p className="whitespace-pre-wrap break-words text-sm">
          <Sensitive className="max-w-full">{text}</Sensitive>
        </p>
      )}
      <div>
        <Button size="sm" variant="outline" onClick={() => setDraft(text)}>
          {tc("edit")}
        </Button>
      </div>
    </div>
  );
}

function ConfirmClear({
  open,
  count,
  pending,
  onClose,
  onConfirm,
}: {
  open: boolean;
  count: number;
  pending: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("Assistant");
  const tc = useTranslations("Common");
  const isDesktop = useMediaQuery("(min-width: 640px)");
  return (
    <Portal>
      <MorphingModal
        viewId={open ? "clear-memories" : null}
        onClose={onClose}
        placement={isDesktop ? "center" : "bottom"}
        className="max-w-sm"
      >
        <div className="flex flex-col gap-4">
          <p className="text-foreground text-sm">{t("clearMemoriesConfirm", { count })}</p>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={onClose} disabled={pending}>
              {tc("cancel")}
            </Button>
            <Button size="sm" variant="destructive" onClick={onConfirm} disabled={pending}>
              {t("clearMemoriesButton")}
            </Button>
          </div>
        </div>
      </MorphingModal>
    </Portal>
  );
}
