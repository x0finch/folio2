import { cn, PromptInput, Tooltip } from "@folio/ui";
import { FileText, Incognito } from "@folio/ui/icons";
import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { ATTACHMENT_ACCEPT } from "@/lib/core/assistant-attachment";
import type { ProviderModels } from "@/lib/queries/assistant";
import { AttachedFiles } from "./attached-files";
import { splitModelRef } from "./conversation-view";
import { readDraft, writeDraft } from "./draft";
import { ModelPicker } from "./model-picker";

/**
 * The owner's next message: Enter sends, Shift+Enter breaks the line, nothing to send keeps the
 * button off. The model beside it is the conversation's pick, or the default until one is made.
 * Private mode sends what follows without memory: the assistant neither reads nor keeps any.
 * What is being written is kept as a draft under `draftOf`, except in private mode, where nothing
 * typed is stored anywhere.
 * Files picked from the add menu are saved by `onAttach` and go with the next message; a private
 * message reads no files, so private mode offers none and drops the ones picked.
 */
const MAX_ATTACHED_FILES = 5;

export function Composer({
  groups,
  pick,
  defaultModel,
  onPick,
  onSend,
  isPrivate = false,
  onPrivateChange,
  draftOf,
  onAttach,
}: {
  groups: ReadonlyArray<ProviderModels>;
  pick: string | undefined;
  defaultModel: string | null;
  onPick: (ref: string | undefined) => void;
  onSend: (text: string, files: ReadonlyArray<string>) => void;
  isPrivate?: boolean;
  onPrivateChange?: (isPrivate: boolean) => void;
  /** Whose draft this is; without it nothing is kept. */
  draftOf?: string;
  /** Saves a picked file and answers with its path, or nothing when it could not be kept. */
  onAttach?: (file: File) => Promise<string | undefined>;
}) {
  const t = useTranslations("Assistant");
  const current = pick ?? defaultModel ?? undefined;
  const picker = useRef<HTMLInputElement>(null);
  const [attached, setAttached] = useState<ReadonlyArray<string>>([]);
  const canAttach = onAttach !== undefined && !isPrivate;

  async function attach(picked: ReadonlyArray<File>) {
    if (onAttach === undefined) return;
    for (const file of picked) {
      const path = await onAttach(file);
      if (path !== undefined)
        setAttached((now) =>
          now.includes(path) || now.length >= MAX_ATTACHED_FILES ? now : [...now, path],
        );
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <AttachedFiles
        files={attached}
        onRemove={(path) => setAttached((now) => now.filter((kept) => kept !== path))}
        className="px-2"
      />
      {canAttach ? (
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          accept={ATTACHMENT_ACCEPT}
          aria-label={t("attachFile")}
          onChange={(event) => {
            const picked = [...(event.target.files ?? [])];
            // Emptied so picking the same file again is a change the next time too.
            event.target.value = "";
            void attach(picked);
          }}
        />
      ) : null}
      <PromptInput
        actions={
          canAttach
            ? [
                {
                  value: "file",
                  label: t("attachFile"),
                  description: t("attachFileHint"),
                  icon: <FileText />,
                  disabled: attached.length >= MAX_ATTACHED_FILES,
                },
              ]
            : []
        }
        onAction={() => picker.current?.click()}
        minRows={1}
        maxRows={8}
        defaultValue={draftOf === undefined || isPrivate ? "" : readDraft(draftOf)}
        onValueChange={(text) => {
          if (draftOf !== undefined) writeDraft(draftOf, isPrivate ? "" : text);
        }}
        onSubmit={(text) => {
          if (draftOf !== undefined) writeDraft(draftOf, "");
          onSend(text, attached);
          setAttached([]);
        }}
        labels={{
          placeholder: isPrivate ? t("privatePlaceholder") : t("placeholder"),
          label: t("messageLabel"),
          send: t("send"),
        }}
        leadingAction={
          <>
            {onPrivateChange ? (
              <Tooltip content={t("privateMode")} side="top">
                <button
                  type="button"
                  aria-label={t("privateMode")}
                  aria-pressed={isPrivate}
                  onClick={() => {
                    if (draftOf !== undefined && !isPrivate) writeDraft(draftOf, "");
                    if (!isPrivate) setAttached([]);
                    onPrivateChange(!isPrivate);
                  }}
                  className={cn(
                    "flex size-8 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    isPrivate && "bg-muted text-foreground",
                  )}
                >
                  <Incognito />
                </button>
              </Tooltip>
            ) : null}
            <ModelPicker
              groups={groups}
              value={current}
              // Picking the default again is no pick: a later change of default then applies here too.
              onChange={(ref) => onPick(ref === defaultModel ? undefined : ref)}
              // Before the list arrives the pick has no name yet; its id says which one it is.
              placeholder={
                groups.length > 0
                  ? t("chooseModel")
                  : (splitModelRef(current)?.model ?? t("chooseModel"))
              }
              ariaLabel={t("chooseModel")}
              side="top"
              className="h-8 w-36 border-transparent px-3 hover:bg-muted sm:w-56"
            />
          </>
        }
      />
    </div>
  );
}
