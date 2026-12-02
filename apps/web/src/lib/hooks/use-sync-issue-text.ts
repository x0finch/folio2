import type { AccountSyncIssue } from "@folio/db";
import { useFormatter, useTranslations } from "use-intl";
import { useSyncFailureText } from "@/lib/hooks/use-sync-failure-text";
import { useWalletName } from "@/lib/hooks/use-wallet-name";

/**
 * The last sync's trouble in a few words: the wallets it couldn't read, or why it failed, and when
 * it is tried again if that is already planned.
 */
export function useSyncIssueText(): (issue: AccountSyncIssue) => string {
  const t = useTranslations("Accounts");
  const format = useFormatter();
  const failureText = useSyncFailureText();
  const walletName = useWalletName();
  return (issue) => {
    const what = issue.wallets
      ? t("walletsNotUpdated", {
          wallets: [...new Set(issue.wallets.map(walletName))].join(", "),
        })
      : failureText(issue.failure, { retrying: issue.retryAt !== undefined });
    if (issue.retryAt === undefined) return what;
    const time = format.dateTime(issue.retryAt, { hour: "numeric", minute: "2-digit" });
    return t("tryingAgainAt", { what, time });
  };
}
