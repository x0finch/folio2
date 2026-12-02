import type { AccountSyncIssue } from "@folio/db";
import { useTranslations } from "use-intl";
import { useSyncFailureText } from "@/lib/hooks/use-sync-failure-text";

/** The last sync's trouble in a few words: the wallets it couldn't read, or why it failed. */
export function useSyncIssueText(): (issue: AccountSyncIssue) => string {
  const t = useTranslations("Accounts");
  const failureText = useSyncFailureText();
  return (issue) =>
    issue.wallets
      ? t("walletsNotUpdated", { wallets: issue.wallets.map((w) => w.name).join(", ") })
      : failureText(issue.failure);
}
