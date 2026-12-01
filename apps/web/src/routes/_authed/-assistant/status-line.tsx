import { Button, toast } from "@folio/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import type { AssistantStatus } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { resumeAssistant } from "@/lib/server/assistant";
import { budgetSpent } from "./conversation-view";

/** Owner's own pause reads as "Paused"; any other reason is the kernel's, shown as it gave it. */
const OWNER_PAUSE_REASON = "paused by the owner";

/** Why the assistant is not answering right now, with Resume where that is the owner's to give. */
export function StatusLine({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Assistant");
  const queryClient = useQueryClient();
  const resume = useMutation({
    mutationFn: () => resumeAssistant(),
    onError: () => toast.error(t("resumeFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.state"),
  });

  if (status.state === "paused") {
    const reason = status.pausedBecause;
    return (
      <div className="flex items-center justify-between gap-4 px-2 text-sm" data-slot="status-line">
        <span className="min-w-0 text-muted-foreground">
          {reason && reason !== OWNER_PAUSE_REASON ? t("pausedBecause", { reason }) : t("paused")}
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={resume.isPending}
          onClick={() => resume.mutate()}
        >
          {t("resume")}
        </Button>
      </div>
    );
  }
  if (budgetSpent(status))
    return (
      <p className="px-2 text-muted-foreground text-sm" data-slot="status-line">
        {t("budgetSpent")}
      </p>
    );
  return null;
}
