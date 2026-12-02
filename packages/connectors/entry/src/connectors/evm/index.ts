import { Defi, Spot } from "@folio/connectors-basic";
import { rabbyBalance, zerionBalance } from "@folio/upstreams";
import { z } from "zod";
import { defineConnector } from "../../connector";
import { evmAccountCreds } from "./creds";

// Order is priority: rabby is the default (no API key, two requests cover all chains); zerion is
// kept disabled as a fallback for runtime source selection.
const ETH_LOGO = "https://assets.coingecko.com/coins/images/279/large/ethereum.png";

export const evm = defineConnector({
  id: "evm",
  label: "EVM",
  logo: ETH_LOGO,
  group: "on-chain",
  account: { creds: evmAccountCreds },
  balance: {
    schema: z.discriminatedUnion("kind", [Spot, Defi]),
    providers: [rabbyBalance, zerionBalance],
  },
});
