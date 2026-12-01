import { Button, Message, MessageContent } from "@folio/ui";
import { useFormatter, useTranslations } from "use-intl";
import type { PendingApproval } from "@/lib/queries/assistant";
import { approvalArgs, toolWords } from "./conversation-view";

// Tools whose request reads better in the owner's language than in the tool's own name.
const TOOL_WORDS = { propose_goals: "toolProposeGoals" } as const;

const isKnownTool = (tool: string): tool is keyof typeof TOOL_WORDS => tool in TOOL_WORDS;

/** What the assistant wants to run, in plain words, and the owner's two answers. */
export function ApprovalCard({
  approval,
  pending,
  onAnswer,
}: {
  approval: PendingApproval;
  pending: boolean;
  onAnswer: (decision: "approve" | "deny") => void;
}) {
  const t = useTranslations("Assistant");
  const format = useFormatter();
  const action = isKnownTool(approval.tool)
    ? t(TOOL_WORDS[approval.tool])
    : toolWords(approval.tool);
  const args = approvalArgs(approval.args);
  const at = (time: number) =>
    format.dateTime(time, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const when =
    approval.proceedsAt !== null
      ? t("approvalProceeds", { time: at(approval.proceedsAt) })
      : approval.expiresAt !== null
        ? t("approvalExpires", { time: at(approval.expiresAt) })
        : null;
  return (
    <Message from="assistant" data-kind="approval">
      <MessageContent>
        <div className="flex w-full max-w-md flex-col gap-4 rounded-2xl border border-border p-4">
          <p className="font-medium text-sm">{t("approvalAsk", { action })}</p>
          {args.length > 0 ? (
            <dl className="flex flex-col gap-2 text-sm">
              {args.map((arg) => (
                <div key={arg.name} className="flex flex-col gap-1">
                  {arg.name ? <dt className="text-muted-foreground text-xs">{arg.name}</dt> : null}
                  <dd className="whitespace-pre-wrap break-words">{arg.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {when ? <p className="text-muted-foreground text-xs">{when}</p> : null}
          <div className="flex gap-2">
            <Button size="sm" disabled={pending} onClick={() => onAnswer("approve")}>
              {t("approve")}
            </Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => onAnswer("deny")}>
              {t("decline")}
            </Button>
          </div>
        </div>
      </MessageContent>
    </Message>
  );
}
