import type { Spot } from "@folio/connectors-basic";
import { Effect } from "effect";
import { balanceUpstream } from "../../runtime/balance";
import { failedBucketsNote, fetchBuckets } from "../../runtime/buckets";
import { defineUpstream } from "../../runtime/define";
import { FUTURES_NOT_COUNTED } from "../../runtime/note-format";
import { BybitCreds, earnPositions, fundingBalances, walletBalance } from "./api";
import {
  BYBIT_API_BASE,
  BYBIT_API_BASE_OVERRIDE,
  EARN_CATEGORY_FLEXIBLE,
  EARN_CATEGORY_ONCHAIN,
  ID,
} from "./constants";
import { buildPriceHint, parseEarn, parseFunding, parseUnified } from "./parse";

// No deployment key: every request is signed with the account's own key.
export const bybit = defineUpstream({
  id: ID,
  label: "Bybit",
  base: BYBIT_API_BASE,
  baseOverride: BYBIT_API_BASE_OVERRIDE,
});

export const bybitBalance = balanceUpstream(bybit, {
  account: BybitCreds,

  fetch: (call, { creds }) =>
    Effect.gen(function* () {
      const { ok, failed, unread, missed, kept } = yield* fetchBuckets(
        {
          Unified: walletBalance(call, creds),
          Funding: fundingBalances(call, creds),
          "Earn (Flexible)": earnPositions(call, creds, EARN_CATEGORY_FLEXIBLE),
          "Earn (On-chain)": earnPositions(call, creds, EARN_CATEGORY_ONCHAIN),
        },
        {
          Unified: "spot",
          Funding: "funding",
          "Earn (Flexible)": "earn",
          "Earn (On-chain)": "earn",
        },
      );

      const unified = ok.Unified?.result?.list?.[0];
      const coins = unified?.coin ?? [];
      // Unified prices value funding / earn rows; without them those wait for the oracle.
      const hint = buildPriceHint(coins);
      const balances: Spot[] = [
        ...parseUnified(coins),
        ...parseFunding(ok.Funding?.result?.balance ?? [], hint),
        ...parseEarn(ok["Earn (Flexible)"]?.result?.list ?? [], "Flexible", hint),
        ...parseEarn(ok["Earn (On-chain)"]?.result?.list ?? [], "On-chain", hint),
      ];

      // Perps aren't parsed; a non-zero totalPerpUPL (no extra request) is the uPnL walletBalance leaves out.
      const upl = Number(unified?.totalPerpUPL ?? 0);
      const note = [
        failedBucketsNote("Buckets not synced", failed),
        unified && upl !== 0 ? FUTURES_NOT_COUNTED : undefined,
      ].filter((n) => n !== undefined);
      return { balances, note: note.length ? note : undefined, unread, missed, kept };
    }),

  // Bad credentials come back as HTTP 200 + a 1000x retCode, which `api.ts` maps to auth.
  verify: (call, { creds }) => walletBalance(call, creds),
});
