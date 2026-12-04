import { cn, Message, MessageContent, toast } from "@folio/ui";
import { ArrowDown, ChevronDown, FileText } from "@folio/ui/icons";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { getFile } from "@/lib/server/assistant";
import { download, FileContent, nameOf } from "./files-section";
import { ICON_BUTTON } from "./sheet-styles";

/** The files a run wrote for the owner, where it happened: read and downloaded without leaving the thread. */
export function MadeCard({ paths }: { paths: ReadonlyArray<string> }) {
  if (paths.length === 0) return null;
  return (
    <Message from="assistant" data-kind="made">
      <MessageContent>
        <ul className="flex w-full max-w-md flex-col divide-y divide-border rounded-2xl border border-border px-3">
          {paths.map((path) => (
            <MadeFile key={path} path={path} />
          ))}
        </ul>
      </MessageContent>
    </Message>
  );
}

function MadeFile({ path }: { path: string }) {
  const t = useTranslations("Assistant");
  const [open, setOpen] = useState(false);
  const errorText = useErrorText();
  const save = useMutation({
    mutationFn: () => getFile({ data: { path } }),
    onSuccess: (file) => download(file.path, file.content),
    onError: (error) => toast.error(errorText(error, t("fileDownloadFailed"))),
  });
  const name = nameOf(path);
  return (
    <li className="flex flex-col gap-3 py-3" data-made={path}>
      <div className="flex items-center gap-3">
        <FileText className="size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-sm">{name}</p>
          {name === path ? null : (
            <p className="truncate font-mono text-muted-foreground text-xs">{path}</p>
          )}
        </div>
        <button
          type="button"
          aria-label={t("downloadFile", { path })}
          onClick={() => save.mutate()}
          disabled={save.isPending}
          className={ICON_BUTTON}
        >
          <ArrowDown />
        </button>
        <button
          type="button"
          aria-expanded={open}
          aria-label={t(open ? "hideFile" : "showFile", { path })}
          onClick={() => setOpen(!open)}
          className={ICON_BUTTON}
        >
          <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
        </button>
      </div>
      {open ? <FileContent path={path} /> : null}
    </li>
  );
}
