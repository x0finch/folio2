import type { Note } from "@folio/connectors-basic";
import { useTranslations } from "use-intl";
import { useWalletName } from "@/lib/hooks/use-wallet-name";

// In order of precedence: a wallet carried over shows its last balances whatever else failed in it.
const SENTENCE = {
  transient: "walletsCarried",
  auth: "walletsNeedPermission",
  other: "walletsNotRead",
} as const;
type Reason = keyof typeof SENTENCE;
const REASONS = Object.keys(SENTENCE) as Reason[];

/**
 * A note the app can word itself (the wallets a sync couldn't read, or a known fixed sentence) in
 * the reader's language, with wallets named as their tabs are; any other note as its upstream
 * wrote it.
 */
export function useLocalizedNote(): (note: Note) => Note {
  const t = useTranslations("Accounts");
  const walletName = useWalletName();
  return (note) => {
    if (note.says === "futuresNotCounted") {
      return { ...note, title: t("futuresNotCountedTitle"), content: t("futuresNotCounted") };
    }
    const failed = note.failedWallets;
    if (!failed || failed.length === 0) return note;
    // Two buckets of one wallet can fail differently; the wallet gets one sentence, never two.
    const reasonOf = new Map<string, Reason>();
    for (const f of failed) {
      const name = walletName(f);
      const held = reasonOf.get(name);
      if (held === undefined || REASONS.indexOf(f.reason) < REASONS.indexOf(held)) {
        reasonOf.set(name, f.reason);
      }
    }
    const content = REASONS.flatMap((reason) => {
      const names = [...reasonOf].filter(([, r]) => r === reason).map(([name]) => name);
      return names.length > 0 ? [t(SENTENCE[reason], { wallets: names.join(" / ") })] : [];
    }).join("; ");
    return { ...note, title: t("walletsNotSynced"), content };
  };
}
