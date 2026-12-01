import { Button } from "@folio/ui";
import { ChatDots } from "@folio/ui/icons";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { type AssistantStatus, assistantStatusQuery } from "@/lib/queries/assistant";
import { revealAssistantSettings } from "@/routes/_authed/-settings/assistant-anchor";
import { Conversation } from "./conversation";
import { PROVIDER_NAMES, splitModelRef } from "./conversation-view";

export function Assistant() {
  const { data: status } = useSuspenseQuery(assistantStatusQuery());
  if (status.state === "active" || status.state === "paused")
    return <Conversation status={status} />;
  return <AssistantEmptyState status={status} />;
}

/** One calm line on what is missing, and the way to the settings that fix it. */
export function AssistantEmptyState({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Assistant");
  const navigate = useNavigate();
  const provider = splitModelRef(status.defaultModel)?.provider ?? "";
  const line =
    status.state === "needs-default"
      ? t("emptyNeedsDefault")
      : status.state === "needs-key"
        ? t("emptyNeedsKey", { provider: PROVIDER_NAMES[provider] ?? provider })
        : t("emptyDormant");
  return (
    <div className="flex flex-col items-center gap-6 py-24 text-center">
      <ChatDots className="text-muted-foreground" />
      <p className="max-w-sm text-sm">{line}</p>
      <Button
        variant="outline"
        size="sm"
        onClick={() =>
          navigate({ to: "/{-$page}", params: { page: "settings" } }).then(revealAssistantSettings)
        }
      >
        {t("openSettings")}
      </Button>
    </div>
  );
}
