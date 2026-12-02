import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import {
  HIDE_BALANCES_CACHE_KEY,
  parseCachedHideBalances,
  resolveInitialEnabled,
  serializeHideBalances,
} from "./balance-privacy";

// `hideBalances` comes in as a prop rather than importing the query here: that query pulls in
// the server-fn surface, which node component tests of <Sensitive> can't load.

interface BalancePrivacy {
  /** The hide-balances setting as it applies now. Nothing reveals every value at once: a tap on
   * one <Sensitive> peeks at that figure only, so the screen never contradicts the setting. */
  hidden: boolean;
}

// Without a provider (isolated component tests) render unhidden rather than throw.
const PRIVACY_OFF: BalancePrivacy = { hidden: false };

const BalancePrivacyContext = createContext<BalancePrivacy | null>(null);

export function useBalancePrivacy(): BalancePrivacy {
  return useContext(BalancePrivacyContext) ?? PRIVACY_OFF;
}

// Cached so a cold start doesn't flash before the server value arrives; storage errors fall
// back to "no cache", which is fail-closed.
function readCachedHideBalances(): boolean | null {
  try {
    return parseCachedHideBalances(localStorage.getItem(HIDE_BALANCES_CACHE_KEY));
  } catch {
    return null;
  }
}
function writeCachedHideBalances(value: boolean): void {
  try {
    localStorage.setItem(HIDE_BALANCES_CACHE_KEY, serializeHideBalances(value));
  } catch {}
}

export function BalancePrivacyProvider({
  hideBalances,
  children,
}: {
  /** `undefined` = not loaded yet. */
  hideBalances: boolean | undefined;
  children: ReactNode;
}) {
  const [cached] = useState(() => resolveInitialEnabled(readCachedHideBalances()));
  const hidden = hideBalances ?? cached;

  useEffect(() => {
    if (hideBalances !== undefined) writeCachedHideBalances(hideBalances);
  }, [hideBalances]);

  const value = useMemo<BalancePrivacy>(() => ({ hidden }), [hidden]);
  return <BalancePrivacyContext.Provider value={value}>{children}</BalancePrivacyContext.Provider>;
}
