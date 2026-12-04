import { cn, Skeleton, toast, useHoverCapable } from "@folio/ui";
import { ArrowDown, ChevronDown, Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type FileItem, fileQuery, filesQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { deleteFile, getFile } from "@/lib/server/assistant";
import { Markdown } from "./markdown";
import { otherFiles } from "./panel-view";
import { ICON_BUTTON } from "./sheet-styles";

// The text files the assistant keeps outside its memory and skills: pages it saved, scripts it runs,
// reports it wrote. The owner reads one, downloads it, or deletes it; the next run is told of a
// deletion.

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
  const files = otherFiles(data);
  const [open, setOpen] = useState<string | null>(null);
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
    <section className="flex flex-col" aria-label={t("filesTitle")}>
      <h3 className="font-medium text-muted-foreground text-xs">{t("filesTitle")}</h3>
      {files.length === 0 ? (
        <p className="py-6 text-center text-muted-foreground text-sm">{t("filesEmpty")}</p>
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
  busy,
}: {
  file: FileItem;
  open: boolean;
  onToggle: () => void;
  onDownload: () => void;
  onDelete: () => void;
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
      {open ? <FileContent path={file.path} /> : null}
    </li>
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
