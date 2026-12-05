import { cn, PromptInput, Tooltip } from "@folio/ui";
import { Incognito } from "@folio/ui/icons";
import { useTranslations } from "use-intl";
import type { ProviderModels } from "@/lib/queries/assistant";
import { splitModelRef } from "./conversation-view";
import { readDraft, writeDraft } from "./draft";
import { ModelPicker } from "./model-picker";

/**
 * The owner's next message: Enter sends, Shift+Enter breaks the line, nothing to send keeps the
 * button off. The model beside it is the conversation's pick, or the default until one is made.
 * Private mode sends what follows without memory: the assistant neither reads nor keeps any.
 * What is being written is kept as a draft under `draftOf`, except in private mode, where nothing
 * typed is stored anywhere.
 */
export function Composer({
  groups,
  pick,
  defaultModel,
  onPick,
  onSend,
  isPrivate = false,
  onPrivateChange,
  draftOf,
}: {
  groups: ReadonlyArray<ProviderModels>;
  pick: string | undefined;
  defaultModel: string | null;
  onPick: (ref: string | undefined) => void;
  onSend: (text: string) => void;
  isPrivate?: boolean;
  onPrivateChange?: (isPrivate: boolean) => void;
  /** Whose draft this is; without it nothing is kept. */
  draftOf?: string;
}) {
  const t = useTranslations("Assistant");
  const current = pick ?? defaultModel ?? undefined;
  return (
    <PromptInput
      minRows={1}
      maxRows={8}
      defaultValue={draftOf === undefined || isPrivate ? "" : readDraft(draftOf)}
      onValueChange={(text) => {
        if (draftOf !== undefined) writeDraft(draftOf, isPrivate ? "" : text);
      }}
      onSubmit={(text) => {
        if (draftOf !== undefined) writeDraft(draftOf, "");
        onSend(text);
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
  );
}
