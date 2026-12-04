import { Button, cn, Input, Skeleton, toast, useHoverCapable } from "@folio/ui";
import { ChevronDown, Pencil, Plus, Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type FileItem, fileQuery, filesQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { deleteFile, saveFile } from "@/lib/server/assistant";
import { fileNameProblem, folderFiles, type PanelFolder } from "./panel-view";
import { ICON_BUTTON, TEXTAREA_CLASS } from "./sheet-styles";

// One folder of the assistant's files (its memory or its skills) as plain text: listed, opened to
// read, edited, added and deleted. The assistant reads the same files, so an edit here is what its
// next run sees.

const DATE_TIME = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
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

export function FolderTab({ folder, empty }: { folder: PanelFolder; empty: string }) {
  const t = useTranslations("Assistant");
  const { data } = useSuspenseQuery(filesQuery());
  const files = folderFiles(data, folder);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-col gap-3 pt-4">
      <div className="flex justify-end">
        <Button size="sm" variant="outline" onClick={() => setAdding(true)} disabled={adding}>
          <Plus />
          {t("newFile")}
        </Button>
      </div>
      {adding ? <NewFile folder={folder} onDone={() => setAdding(false)} /> : null}
      {files.length === 0 && !adding ? (
        <p className="py-8 text-center text-muted-foreground text-sm">{empty}</p>
      ) : (
        <ul className="flex flex-col">
          {files.map((file) => (
            <FileRow
              key={file.path}
              file={file}
              name={file.path.slice(folder.length)}
              open={open === file.path}
              onToggle={() => setOpen(open === file.path ? null : file.path)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function FileRow({
  file,
  name,
  open,
  onToggle,
}: {
  file: FileItem;
  name: string;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const hoverCapable = useHoverCapable();
  const [editing, setEditing] = useState(false);
  const remove = useFileWrite(() => deleteFile({ data: { path: file.path } }));
  return (
    <li className="group flex flex-col gap-3 py-3" data-file={file.path}>
      <div className="flex items-center gap-3">
        <button
          type="button"
          aria-expanded={open}
          aria-label={t(open ? "hideFile" : "showFile", { path: name })}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-full text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1">
            <span className="block break-all font-medium font-mono text-sm">{name}</span>
            <span className="mt-1 block text-muted-foreground text-xs">
              {format.dateTime(file.updatedAt, DATE_TIME)}
            </span>
          </span>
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
            aria-label={t("editFile", { path: name })}
            onClick={() => setEditing(true)}
            className={ICON_BUTTON}
          >
            <Pencil />
          </button>
          <button
            type="button"
            aria-label={t("deleteFile", { path: name })}
            onClick={() => remove.mutate(undefined)}
            disabled={remove.isPending}
            className={ICON_BUTTON}
          >
            <Trash2 />
          </button>
        </div>
      </div>
      {editing ? (
        <FileEditor path={file.path} onDone={() => setEditing(false)} />
      ) : open ? (
        <FileText path={file.path} />
      ) : null}
    </li>
  );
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

function FileText({ path }: { path: string }) {
  const { data: file } = useQuery(fileQuery(path));
  if (file === undefined) return <ContentSkeleton />;
  return (
    <div className="rounded-2xl bg-muted/40 p-3">
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-sans text-sm">
        <Sensitive className="max-w-full">{file.content}</Sensitive>
      </pre>
    </div>
  );
}

function FileEditor({ path, onDone }: { path: string; onDone: () => void }) {
  const { data: file } = useQuery(fileQuery(path));
  if (file === undefined) return <ContentSkeleton />;
  return <TextForm path={path} initial={file.content} onDone={onDone} />;
}

function NewFile({ folder, onDone }: { folder: PanelFolder; onDone: () => void }) {
  const t = useTranslations("Assistant");
  const [name, setName] = useState("");
  const problem = name === "" ? undefined : fileNameProblem(name);
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-border p-3">
      <Input
        value={name}
        onChange={setName}
        placeholder={folder === "skills/" ? "weekly-review.md" : "risk.md"}
        aria-label={t("fileName")}
      />
      {problem !== undefined ? (
        <p className="text-destructive text-xs">{t("fileNameProblem")}</p>
      ) : null}
      <TextForm
        path={name === "" || problem !== undefined ? undefined : `${folder}${name}`}
        initial=""
        onDone={onDone}
      />
    </div>
  );
}

function TextForm({
  path,
  initial,
  onDone,
}: {
  path: string | undefined;
  initial: string;
  onDone: () => void;
}) {
  const t = useTranslations("Assistant");
  const tc = useTranslations("Common");
  const [text, setText] = useState(initial);
  const save = useFileWrite(
    (data: { path: string; content: string }) => saveFile({ data }),
    onDone,
  );
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (path !== undefined) save.mutate({ path, content: text });
      }}
    >
      <textarea
        aria-label={t("fileText")}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className={TEXTAREA_CLASS}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone} disabled={save.isPending}>
          {tc("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={path === undefined || save.isPending}>
          {tc("save")}
        </Button>
      </div>
    </form>
  );
}
