import { Button, Skeleton, toast } from "@folio/ui";
import { Pencil } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { fileHistoryQuery, fileQuery, filesQuery, fileVersionQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { restoreFileVersion, saveFile } from "@/lib/server/assistant";
import { MEMORY_PAGE } from "./panel-view";
import { TEXTAREA_CLASS } from "./sheet-styles";

// The assistant's memory: one page of plain text the reader edits. The assistant reads the same
// text, so an edit here is what its next run sees.

const CONTENT_SKELETON_ROWS = 3;

function useFileWrite<V>(write: (vars: V) => Promise<unknown>, onDone?: () => void) {
  const t = useTranslations("Assistant");
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  return useMutation({
    mutationFn: write,
    onSuccess: (result) => {
      if ((result as { secretsRemoved?: number } | undefined)?.secretsRemoved)
        toast.message(t("secretsRemoved"));
      onDone?.();
    },
    onError: (error) => toast.error(errorText(error, t("memorySaveFailed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.memory"),
  });
}

function ContentSkeleton() {
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-muted/40 p-3">
      {Array.from({ length: CONTENT_SKELETON_ROWS }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
        <Skeleton key={i} className="h-4 w-full" />
      ))}
    </div>
  );
}

function PlainText({ text }: { text: string }) {
  return (
    <pre className="whitespace-pre-wrap break-words font-sans text-sm">
      <Sensitive className="max-w-full">{text}</Sensitive>
    </pre>
  );
}

function FormButtons({ onCancel, saving }: { onCancel: () => void; saving: boolean }) {
  const tc = useTranslations("Common");
  return (
    <div className="flex justify-end gap-2">
      <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={saving}>
        {tc("cancel")}
      </Button>
      <Button type="submit" size="sm" disabled={saving}>
        {tc("save")}
      </Button>
    </div>
  );
}

export function MemoryPage() {
  const t = useTranslations("Assistant");
  const { data } = useSuspenseQuery(filesQuery());
  const exists = data.some((file) => file.path === MEMORY_PAGE);
  const { data: page } = useQuery({ ...fileQuery(MEMORY_PAGE), enabled: exists });
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState(false);
  const save = useFileWrite(
    (content: string) => saveFile({ data: { path: MEMORY_PAGE, content } }),
    () => setEditing(false),
  );
  if (exists && page === undefined) return <ContentSkeleton />;
  const text = page?.content ?? "";
  return (
    <div className="flex flex-col gap-3">
      {editing ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const content = new FormData(event.currentTarget).get("memory");
            save.mutate(typeof content === "string" ? content : "");
          }}
        >
          <textarea
            name="memory"
            aria-label={t("memoryText")}
            defaultValue={text}
            className={TEXTAREA_CLASS}
          />
          <FormButtons onCancel={() => setEditing(false)} saving={save.isPending} />
        </form>
      ) : (
        <>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={history}
              onClick={() => setHistory(!history)}
            >
              {t("memoryHistory")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              <Pencil />
              {t("editMemory")}
            </Button>
          </div>
          {text.trim() === "" ? (
            <p className="py-8 text-center text-muted-foreground text-sm">{t("memoryEmpty")}</p>
          ) : (
            <div className="rounded-2xl bg-muted/40 p-3">
              <PlainText text={text} />
            </div>
          )}
          {history ? <MemoryHistory /> : null}
        </>
      )}
    </div>
  );
}

const VERSION_TIME = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
} as const;

/** Every text the page held, newest first: read one, or put it back. */
function MemoryHistory() {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const { data: versions } = useQuery(fileHistoryQuery(MEMORY_PAGE));
  const [open, setOpen] = useState<number | null>(null);
  const restore = useFileWrite((id: number) =>
    restoreFileVersion({ data: { path: MEMORY_PAGE, id } }),
  );
  if (versions === undefined) return <ContentSkeleton />;
  if (versions.length === 0)
    return <p className="py-4 text-center text-muted-foreground text-sm">{t("memoryNoHistory")}</p>;
  return (
    <section className="flex flex-col" aria-label={t("memoryHistory")}>
      <ul className="flex flex-col divide-y divide-border">
        {versions.map((version, index) => (
          <li key={version.id} className="flex flex-col gap-3 py-3" data-version={version.id}>
            <div className="flex items-center gap-3">
              <p className="min-w-0 flex-1 text-sm">
                {format.dateTime(version.updatedAt, VERSION_TIME)}
                <span className="text-muted-foreground">
                  {" · "}
                  {t(version.writtenBy === "owner" ? "memoryByYou" : "memoryByAssistant")}
                  {index === 0 ? ` · ${t("memoryCurrent")}` : ""}
                </span>
              </p>
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={open === version.id}
                onClick={() => setOpen(open === version.id ? null : version.id)}
              >
                {t(open === version.id ? "memoryHideVersion" : "memoryShowVersion")}
              </Button>
              {index === 0 ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={restore.isPending}
                  onClick={() => restore.mutate(version.id)}
                >
                  {t("memoryRestore")}
                </Button>
              )}
            </div>
            {open === version.id ? <MemoryVersion id={version.id} /> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function MemoryVersion({ id }: { id: number }) {
  const { data } = useQuery(fileVersionQuery(MEMORY_PAGE, id));
  if (data === undefined) return <ContentSkeleton />;
  return (
    <div className="rounded-2xl bg-muted/40 p-3">
      <PlainText text={data.content} />
    </div>
  );
}
