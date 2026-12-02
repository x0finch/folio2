import type { Note } from "@folio/connectors-basic";
import { useTranslations } from "use-intl";
import { useWalletName } from "@/lib/hooks/use-wallet-name";

const SENTENCE = {
  transient: "walletsCarried",
  auth: "walletsNeedPermission",
  other: "walletsNotRead",
} as const;

/**
 * A note the app can word itself (the wallets a sync couldn't read) in the reader's language, with
 * wallets named as their tabs are; any other note as its upstream wrote it.
 */
export function useLocalizedNote(): (note: Note) => Note {
  const t = useTranslations("Accounts");
  const walletName = useWalletName();
  return (note) => {
    const failed = note.failedWallets;
    if (!failed || failed.length === 0) return note;
    const content = (Object.keys(SENTENCE) as (keyof typeof SENTENCE)[])
      .flatMap((reason) => {
        const names = [...new Set(failed.filter((f) => f.reason === reason).map(walletName))];
        return names.length > 0 ? [t(SENTENCE[reason], { wallets: names.join(" / ") })] : [];
      })
      .join("; ");
    return { ...note, title: t("walletsNotSynced"), content };
  };
}
