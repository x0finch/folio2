import { Spot } from "@folio/connectors-basic";
import { blockbookBalance } from "@folio/upstreams";
import { defineConnector } from "../../connector";
import { bitcoinAccountCreds } from "./creds";

const BTC_LOGO = "https://assets.coingecko.com/coins/images/1/large/bitcoin.png";

export const bitcoin = defineConnector({
  id: "bitcoin",
  label: "Bitcoin",
  logo: BTC_LOGO,
  group: "on-chain",
  account: { creds: bitcoinAccountCreds },
  balance: { schema: Spot, providers: [blockbookBalance] },
  // Emits confirmed amounts only (value 0); priced at market.
  valuation: "mark-to-market",
});
