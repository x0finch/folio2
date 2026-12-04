import { Button, cn, Input, Skeleton, toast, useHoverCapable } from "@folio/ui";
import { ChevronDown, Pencil, Plus, Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type FileItem, fileQuery, filesQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { deleteFile, saveFile } from "@/lib/server/assistant";
import { MEMORY_PAGE, newSkillPath, skillFiles, skillParts, skillText } from "./panel-view";
import { ICON_BUTTON, TEXTAREA_CLASS } from "./sheet-styles";

// The assistant's memory page and its skills as plain text the owner reads and edits. The
// assistant reads the same text, so an edit here is what its next run sees. No file names show.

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

function FormButtons({
  onCancel,
  saving,
  canSave = true,
}: {
  onCancel: () => void;
  saving: boolean;
  canSave?: boolean;
}) {
  const tc = useTranslations("Common");
  return (
    <div className="flex justify-end gap-2">
      <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={saving}>
        {tc("cancel")}
      </Button>
      <Button type="submit" size="sm" disabled={saving || !canSave}>
        {tc("save")}
      </Button>
    </div>
  );
}

export function MemoryTab() {
  const t = useTranslations("Assistant");
  const { data } = useSuspenseQuery(filesQuery());
  const exists = data.some((file) => file.path === MEMORY_PAGE);
  const { data: page } = useQuery({ ...fileQuery(MEMORY_PAGE), enabled: exists });
  const [editing, setEditing] = useState(false);
  const save = useFileWrite(
    (content: string) => saveFile({ data: { path: MEMORY_PAGE, content } }),
    () => setEditing(false),
  );
  if (exists && page === undefined) return <ContentSkeleton />;
  const text = page?.content ?? "";
  return (
    <div className="flex flex-col gap-3 pt-4">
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
          <div className="flex justify-end">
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
        </>
      )}
    </div>
  );
}

export function SkillsTab() {
  const t = useTranslations("Assistant");
  const { data } = useSuspenseQuery(filesQuery());
  const files = skillFiles(data);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-col gap-3 pt-4">
      <div className="flex justify-end">
        <Button size="sm" variant="outline" onClick={() => setAdding(true)} disabled={adding}>
          <Plus />
          {t("newSkill")}
        </Button>
      </div>
      {adding ? (
        <SkillForm
          initial={{ title: "", body: "" }}
          pathFor={(title) => newSkillPath(title, data)}
          onDone={() => setAdding(false)}
        />
      ) : null}
      {files.length === 0 && !adding ? (
        <p className="py-8 text-center text-muted-foreground text-sm">{t("skillsEmpty")}</p>
      ) : (
        <ul className="flex flex-col">
          {files.map((file) => (
            <SkillRow
              key={file.path}
              file={file}
              open={open === file.path}
              onToggle={() => setOpen(open === file.path ? null : file.path)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function SkillRow({
  file,
  open,
  onToggle,
}: {
  file: FileItem;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("Assistant");
  const hoverCapable = useHoverCapable();
  const [editing, setEditing] = useState(false);
  const { data } = useQuery(fileQuery(file.path));
  const remove = useFileWrite(() => deleteFile({ data: { path: file.path } }));
  if (data === undefined)
    return (
      <li className="py-3">
        <ContentSkeleton />
      </li>
    );
  const skill = skillParts(data.content);
  return (
    <li className="group flex flex-col gap-3 py-3">
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-label={t(open ? "hideFile" : "showFile", { path: skill.title })}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1 break-words font-medium text-sm">{skill.title}</span>
          <ChevronDown
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        </button>
        <div
          className={cn(
            "flex shrink-0 gap-1 transition-opacity",
            hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={t("editSkill", { title: skill.title })}
            onClick={() => setEditing(true)}
            className={ICON_BUTTON}
          >
            <Pencil />
          </button>
          <button
            type="button"
            aria-label={t("deleteSkill", { title: skill.title })}
            onClick={() => remove.mutate(undefined)}
            disabled={remove.isPending}
            className={ICON_BUTTON}
          >
            <Trash2 />
          </button>
        </div>
      </div>
      {editing ? (
        <SkillForm initial={skill} pathFor={() => file.path} onDone={() => setEditing(false)} />
      ) : open && skill.body !== "" ? (
        <div className="rounded-2xl bg-muted/40 p-3">
          <PlainText text={skill.body} />
        </div>
      ) : null}
    </li>
  );
}

/** An edit keeps the skill's file, so wake-ups that follow it still find it. */
function SkillForm({
  initial,
  pathFor,
  onDone,
}: {
  initial: { title: string; body: string };
  pathFor: (title: string) => string | undefined;
  onDone: () => void;
}) {
  const t = useTranslations("Assistant");
  const [title, setTitle] = useState(initial.title);
  const [body, setBody] = useState(initial.body);
  const save = useFileWrite(
    (data: { path: string; content: string }) => saveFile({ data }),
    onDone,
  );
  const path = pathFor(title);
  return (
    <form
      className="flex flex-col gap-3 rounded-2xl border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (path !== undefined) save.mutate({ path, content: skillText(title, body) });
      }}
    >
      <Input value={title} onChange={setTitle} aria-label={t("skillTitle")} />
      <textarea
        aria-label={t("skillBody")}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        className={TEXTAREA_CLASS}
      />
      <FormButtons onCancel={onDone} saving={save.isPending} canSave={path !== undefined} />
    </form>
  );
}
