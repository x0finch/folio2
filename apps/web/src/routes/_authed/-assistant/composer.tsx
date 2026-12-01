import { PromptInput } from "@folio/ui";
import { useTranslations } from "use-intl";
import type { ProviderModels } from "@/lib/queries/assistant";
import { splitModelRef } from "./conversation-view";
import { ModelPicker } from "./model-picker";

/**
 * The owner's next message: Enter sends, Shift+Enter breaks the line, nothing to send keeps the
 * button off. The model beside it is the conversation's pick, or the default until one is made.
 */
export function Composer({
  groups,
  pick,
  defaultModel,
  onPick,
  onSend,
}: {
  groups: ReadonlyArray<ProviderModels>;
  pick: string | undefined;
  defaultModel: string | null;
  onPick: (ref: string | undefined) => void;
  onSend: (text: string) => void;
}) {
  const t = useTranslations("Assistant");
  const current = pick ?? defaultModel ?? undefined;
  return (
    <PromptInput
      minRows={1}
      maxRows={8}
      onSubmit={(text) => onSend(text)}
      labels={{ placeholder: t("placeholder"), label: t("messageLabel"), send: t("send") }}
      leadingAction={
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
          className="h-8 w-56 border-transparent px-3 hover:bg-muted"
        />
      }
    />
  );
}
