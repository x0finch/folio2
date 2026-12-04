import { Button, cn, Skeleton, toast, useHoverCapable } from "@folio/ui";
import { ArrowDown, ChevronDown, Pencil, Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type FileItem, fileQuery, filesQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { deleteFile, getFile, saveFile } from "@/lib/server/assistant";
import { Markdown } from "./markdown";
import { otherFiles, skillFiles } from "./panel-view";
import { ICON_BUTTON, TEXTAREA_CLASS } from "./sheet-styles";

// The text files the assistant keeps besides its memory: its skills (how it does a job that recurs),
// and the pages it saved, scripts it runs and reports it wrote. The owner reads one, downloads it or
// deletes it, and rewrites a skill; the next run is told of every change.

const DATE_TIME = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
const KILOBYTE = 1_000;
const CONTENT_SKELETON_ROWS = 3;

export const nameOf = (path: string): string => path.split("/").at(-1) ?? path;

/** Hands the browser the file as a download, under its own name. */
export const download = (path: string, content: string) => {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = nameOf(path);
  link.click();
  URL.revokeObjectURL(url);
};

export function FilesSection() {
  const t = useTranslations("Assistant");
  const { data } = useSuspenseQuery(filesQuery());
  return <FileList title={t("filesTitle")} empty={t("filesEmpty")} files={otherFiles(data)} />;
}

export function SkillsSection() {
  const t = useTranslations("Assistant");
  const { data } = useSuspenseQuery(filesQuery());
  return (
    <FileList title={t("skillsTitle")} empty={t("skillsEmpty")} files={skillFiles(data)} editable />
  );
}

function FileList({
  title,
  empty,
  files,
  editable = false,
}: {
  title: string;
  empty: string;
  files: ReadonlyArray<FileItem>;
  editable?: boolean;
}) {
  const t = useTranslations("Assistant");
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  const remove = useMutation({
    mutationFn: (path: string) => deleteFile({ data: { path } }),
    onError: (error) => toast.error(errorText(error, t("memorySaveFailed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.memory"),
  });
  const save = useMutation({
    mutationFn: (path: string) => getFile({ data: { path } }),
    onSuccess: (file) => download(file.path, file.content),
    onError: (error) => toast.error(errorText(error, t("fileDownloadFailed"))),
  });
  return (
    <section className="flex flex-col" aria-label={title}>
      <h3 className="font-medium text-muted-foreground text-xs">{title}</h3>
      {files.length === 0 ? (
        <p className="py-6 text-center text-muted-foreground text-sm">{empty}</p>
      ) : (
        <ul className="flex flex-col">
          {files.map((file) => (
            <FileRow
              key={file.path}
              file={file}
              open={open === file.path}
              onToggle={() => setOpen(open === file.path ? null : file.path)}
              onDownload={() => save.mutate(file.path)}
              onDelete={() => remove.mutate(file.path)}
              {...(editable && {
                editing: editing === file.path,
                onEdit: (on: boolean) => setEditing(on ? file.path : null),
              })}
              busy={
                (remove.isPending && remove.variables === file.path) ||
                (save.isPending && save.variables === file.path)
              }
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function FileRow({
  file,
  open,
  onToggle,
  onDownload,
  onDelete,
  editing = false,
  onEdit,
  busy,
}: {
  file: FileItem;
  open: boolean;
  onToggle: () => void;
  onDownload: () => void;
  onDelete: () => void;
  editing?: boolean;
  /** Present when the reader may rewrite the file. */
  onEdit?: (on: boolean) => void;
  busy: boolean;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const hoverCapable = useHoverCapable();
  // Always KB: a column of sizes reads at a glance only in one unit.
  const size = t("fileKilobytes", {
    count: format.number(file.size / KILOBYTE, {
      maximumFractionDigits: file.size < KILOBYTE ? 2 : 1,
    }),
  });
  return (
    <li className="group flex flex-col gap-3 py-3" data-file={file.path}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="break-all font-medium font-mono text-sm">{file.path}</p>
          <p className="mt-1 text-muted-foreground text-xs">
            {/* sensitive-ok: a file's size in bytes, not money */}
            {size}
            {" · "}
            {format.dateTime(file.updatedAt, DATE_TIME)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={t("deleteFile", { path: file.path })}
            onClick={onDelete}
            disabled={busy}
            className={cn(
              ICON_BUTTON,
              "transition-opacity",
              hoverCapable && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
            )}
          >
            <Trash2 />
          </button>
          {onEdit ? (
            <button
              type="button"
              aria-label={t("editFile", { path: file.path })}
              onClick={() => onEdit(true)}
              disabled={busy || editing}
              className={ICON_BUTTON}
            >
              <Pencil />
            </button>
          ) : null}
          <button
            type="button"
            aria-label={t("downloadFile", { path: file.path })}
            onClick={onDownload}
            disabled={busy}
            className={ICON_BUTTON}
          >
            <ArrowDown />
          </button>
          <button
            type="button"
            aria-expanded={open}
            aria-label={t(open ? "hideFile" : "showFile", { path: file.path })}
            onClick={onToggle}
            className={ICON_BUTTON}
          >
            <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
          </button>
        </div>
      </div>
      {editing && onEdit ? (
        <FileEditor path={file.path} onDone={() => onEdit(false)} />
      ) : open ? (
        <FileContent path={file.path} />
      ) : null}
    </li>
  );
}

/** The file as plain text to rewrite; saved as the reader's own edit. */
function FileEditor({ path, onDone }: { path: string; onDone: () => void }) {
  const t = useTranslations("Assistant");
  const tc = useTranslations("Common");
  const { data: file } = useQuery(fileQuery(path));
  const queryClient = useQueryClient();
  const errorText = useErrorText();
  const save = useMutation({
    mutationFn: (content: string) => saveFile({ data: { path, content } }),
    onSuccess: (result) => {
      if (result.secretsRemoved) toast.message(t("secretsRemoved"));
      onDone();
    },
    onError: (error) => toast.error(errorText(error, t("memorySaveFailed"))),
    onSettled: () => invalidateFor(queryClient, "assistant.memory"),
  });
  if (file === undefined) return <Skeleton className="h-24 w-full" />;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const content = new FormData(event.currentTarget).get("content");
        save.mutate(typeof content === "string" ? content : "");
      }}
    >
      <textarea
        name="content"
        aria-label={t("fileText", { path })}
        defaultValue={file.content}
        className={TEXTAREA_CLASS}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone} disabled={save.isPending}>
          {tc("cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={save.isPending}>
          {tc("save")}
        </Button>
      </div>
    </form>
  );
}

const isMarkdown = (path: string): boolean => path.toLowerCase().endsWith(".md");

/** A file's text, read when shown: Markdown as a page, anything else as it is written. */
export function FileContent({ path }: { path: string }) {
  const { data: file } = useQuery(fileQuery(path));
  return (
    <div className="rounded-2xl bg-muted/40 p-3">
      {file === undefined ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: CONTENT_SKELETON_ROWS }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
            <Skeleton key={i} className="h-4 w-full" />
          ))}
        </div>
      ) : isMarkdown(path) ? (
        <div className="max-h-80 overflow-auto text-sm">
          <Sensitive className="max-w-full">
            <Markdown text={file.content} />
          </Sensitive>
        </div>
      ) : (
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">
          {file.content}
        </pre>
      )}
    </div>
  );
}
