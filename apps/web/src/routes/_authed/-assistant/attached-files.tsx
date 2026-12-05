import { Badge } from "@folio/ui";
import { FileText, X } from "@folio/ui/icons";
import { useTranslations } from "use-intl";
import { attachmentName } from "@/lib/core/assistant-attachment";

/** The files that go with a message, by name; with `onRemove`, each can be taken off again. */
export function AttachedFiles({
  files,
  onRemove,
  className,
}: {
  files: ReadonlyArray<string>;
  onRemove?: (path: string) => void;
  className?: string;
}) {
  const t = useTranslations("Assistant");
  if (files.length === 0) return null;
  return (
    <ul
      aria-label={t("attachedFiles")}
      className={`flex list-none flex-wrap gap-1.5 ${className ?? ""}`}
    >
      {files.map((path) => (
        <li key={path} data-attachment={path}>
          <Badge icon={<FileText className="size-3.5" />} className="max-w-56 rounded-full">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate">{attachmentName(path)}</span>
              {onRemove ? (
                <button
                  type="button"
                  aria-label={t("removeAttachment", { name: attachmentName(path) })}
                  onClick={() => onRemove(path)}
                  className="-mr-1 flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </span>
          </Badge>
        </li>
      ))}
    </ul>
  );
}
