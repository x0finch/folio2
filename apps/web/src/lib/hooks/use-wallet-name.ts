import { useTranslations } from "use-intl";

// The `walletOf` keys the account sheet shows as tabs, by the tab's own label.
const TAB_OF: Record<string, "tokensTab" | "fundingTab" | "earnTab" | "perpsTab"> = {
  spot: "tokensTab",
  funding: "fundingTab",
  earn: "earnTab",
  perp: "perpsTab",
};

/** A wallet named the way its tab is; one the tabs don't know keeps the name its upstream gave. */
export function useWalletName(): (w: {
  readonly name: string;
  readonly wallet?: string;
}) => string {
  const t = useTranslations("Overview");
  return (w) => {
    const tab = w.wallet === undefined ? undefined : TAB_OF[w.wallet];
    return tab ? t(tab) : w.name;
  };
}
