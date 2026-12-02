import { Button, Message, MessageContent } from "@folio/ui";
import type { ReactNode } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { Sensitive } from "@/components/sensitive";
import type { PendingApproval, SettledApproval } from "@/lib/queries/assistant";
import { approvalArgs, toolWords } from "./conversation-view";

// Tools whose request reads better in the owner's language than in the tool's own name.
const TOOL_WORDS = { propose_goals: "toolProposeGoals" } as const;

const isKnownTool = (tool: string): tool is keyof typeof TOOL_WORDS => tool in TOOL_WORDS;

const useAt = () => {
  const format = useFormatter();
  return (time: number) =>
    format.dateTime(time, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

/** What the assistant asked to run, in plain words, with what came of it below. */
function RequestCard({
  request,
  settled,
  children,
}: {
  request: { tool: string; args: string };
  settled: boolean;
  children: ReactNode;
}) {
  const t = useTranslations("Assistant");
  const action = isKnownTool(request.tool) ? t(TOOL_WORDS[request.tool]) : toolWords(request.tool);
  const args = approvalArgs(request.args);
  return (
    <Message from="assistant" data-kind="approval">
      <MessageContent>
        <div className="flex w-full max-w-md flex-col gap-4 rounded-2xl border border-border p-4">
          <p className="font-medium text-sm">
            {t(settled ? "approvalAsked" : "approvalAsk", { action })}
          </p>
          {args.length > 0 ? (
            <dl className="flex flex-col gap-2 text-sm">
              {args.map((arg) => (
                <div key={arg.name} className="flex flex-col gap-1">
                  {arg.name ? <dt className="text-muted-foreground text-xs">{arg.name}</dt> : null}
                  <dd className="whitespace-pre-wrap break-words">
                    {/\d/.test(arg.value) ? <Sensitive>{arg.value}</Sensitive> : arg.value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {children}
        </div>
      </MessageContent>
    </Message>
  );
}

/** A request waiting on the owner, and their two answers. */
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
  const at = useAt();
  const when =
    approval.proceedsAt !== null
      ? t("approvalProceeds", { time: at(approval.proceedsAt) })
      : approval.expiresAt !== null
        ? t("approvalExpires", { time: at(approval.expiresAt) })
        : null;
  return (
    <RequestCard request={approval} settled={false}>
      {when ? <p className="text-muted-foreground text-xs">{when}</p> : null}
      <div className="flex gap-2">
        <Button size="sm" disabled={pending} onClick={() => onAnswer("approve")}>
          {t("approve")}
        </Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => onAnswer("deny")}>
          {t("decline")}
        </Button>
      </div>
    </RequestCard>
  );
}

const DECISION = {
  approved: "approvalApproved",
  denied: "approvalDenied",
  expired: "approvalExpired",
  proceeded: "approvalProceeded",
} as const;

/** A request already settled: what the owner decided and when, in place of the notice that asked. */
export function SettledApprovalCard({ approval }: { approval: SettledApproval }) {
  const t = useTranslations("Assistant");
  const at = useAt();
  const decision = t(DECISION[approval.status], { time: at(approval.decidedAt) });
  return (
    <RequestCard request={approval} settled>
      <p className="text-muted-foreground text-xs" data-decision={approval.status}>
        {approval.ok === false ? `${decision} · ${t("approvalFailed")}` : decision}
      </p>
    </RequestCard>
  );
}
