import { Button, cn } from "@folio/ui";
import { ChatDots, Check } from "@folio/ui/icons";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { type AssistantStatus, assistantStatusQuery } from "@/lib/queries/assistant";
import { revealAssistantSettings } from "@/routes/_authed/-settings/assistant-anchor";
import { DefaultModel, ModelKeys } from "@/routes/_authed/-settings/assistant-card";
import { Conversation } from "./conversation";
import { PROVIDER_NAMES, splitModelRef } from "./conversation-view";

export function Assistant() {
  const { data: status } = useSuspenseQuery(assistantStatusQuery());
  if (status.state === "active" || status.state === "paused")
    return <Conversation status={status} />;
  return <AssistantEmptyState status={status} />;
}

/**
 * Before the assistant can run: what it is, and the steps from here to the first conversation,
 * each done in place. The line under it names what is missing; the settings hold the rest.
 */
export function AssistantEmptyState({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Assistant");
  const tb = useTranslations("Bot");
  const navigate = useNavigate();
  const provider = splitModelRef(status.defaultModel)?.provider ?? "";
  const line =
    status.state === "needs-default"
      ? t("emptyNeedsDefault")
      : status.state === "needs-key"
        ? t("emptyNeedsKey", { provider: PROVIDER_NAMES[provider] ?? provider })
        : t("emptyDormant");
  const keyDone = status.state === "needs-default";
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-8 py-12" data-slot="assistant-intro">
      <div className="flex flex-col items-center gap-3 text-center">
        <ChatDots className="text-muted-foreground" />
        <h2 className="font-semibold text-lg">{tb("intro.title")}</h2>
        <p className="text-muted-foreground text-sm">{tb("intro.body")}</p>
      </div>
      <ol className="flex flex-col gap-6">
        <Step number={1} title={tb("intro.stepKey")} done={keyDone}>
          {keyDone ? null : (
            <>
              <p className="text-muted-foreground text-xs">{tb("intro.stepKeyHint")}</p>
              <ModelKeys />
            </>
          )}
        </Step>
        <Step number={2} title={tb("intro.stepModel")} done={false}>
          <DefaultModel />
        </Step>
        <Step number={3} title={tb("intro.stepHello")} done={false} />
      </ol>
      <div className="flex flex-col items-center gap-3 text-center">
        <p className="max-w-sm text-sm">{line}</p>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            navigate({ to: "/{-$page}", params: { page: "settings" } }).then(
              revealAssistantSettings,
            )
          }
        >
          {t("openSettings")}
        </Button>
      </div>
    </div>
  );
}

function Step({
  number,
  title,
  done,
  children,
}: {
  number: number;
  title: string;
  done: boolean;
  children?: ReactNode;
}) {
  const tb = useTranslations("Bot");
  return (
    <li className="flex gap-3" data-step={number} data-done={done || undefined}>
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full font-medium text-sm tabular-nums",
          done ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
        )}
      >
        {done ? (
          <>
            <Check className="size-4" aria-hidden />
            <span className="sr-only">{tb("intro.done")}</span>
          </>
        ) : (
          number
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-3 pt-0.5">
        <p className="font-medium text-sm">{title}</p>
        {children}
      </div>
    </li>
  );
}
