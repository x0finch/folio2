import {
  type ConnectorId,
  type CredField,
  Defi,
  Spot,
  validateCredentials,
} from "@folio/connectors-basic";
import { Effect } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineConnector } from "../src/connector";
import { addressCreds } from "../src/connectors/address-creds";
import { bitcoinAccountCreds } from "../src/connectors/bitcoin/creds";
import { buildRegistry, connectors, getConnector, registry, selectProvider } from "../src/registry";

// A sample connector built in place (spot + defi subset) to verify registry assembly (buildRegistry/getConnector/selectProvider).
const address = [
  { key: "address", type: "public", validator: z.string().min(1), label: "Address" },
] as const satisfies readonly CredField[];

const evmLike = defineConnector({
  id: "evm-like",
  label: "EVM-like",
  logo: "",
  account: { creds: address },
  balance: {
    schema: z.discriminatedUnion("kind", [Spot, Defi]),
    providers: [
      {
        id: "demo",
        label: "Demo",
        creds: [],
        fetchBalances: (ctx) =>
          Effect.succeed({
            balances: [
              {
                kind: "spot",
                symbol: ctx.account.creds.address,
                tokenRef: `evm:1/${ctx.account.creds.address}`,
                amount: 1,
                value: 1,
              },
              {
                kind: "defi",
                symbol: "x",
                tokenRef: "evm:1/0xdef",
                amount: 1,
                value: 1,
                meta: { protocol: "demo" },
              },
            ],
          }),
        validateAccount: () => Effect.succeed(true),
      },
    ],
  },
});

describe("registry", () => {
  // Checked by typecheck: the contract's id list and the registry can't drift apart.
  it("registers exactly the ConnectorId list", () => {
    expectTypeOf<(typeof connectors)[number]["id"]>().toEqualTypeOf<ConnectorId>();
    expect(new Set(connectors.map((c) => c.id)).size).toBe(connectors.length);
  });

  // Read-only by design: a field asking for signing material would make Folio a custodian.
  it("no connector asks for a private key or seed; on-chain and perp DEX accounts take only public fields", () => {
    for (const c of connectors) {
      for (const field of c.account.creds) {
        const text = `${field.key} ${field.label} ${field.desc ?? ""}`;
        expect(text, `${c.id}.${field.key}`).not.toMatch(/private|seed|mnemonic|recovery/i);
        if (c.group === "on-chain" || c.group === "perp-dex") {
          expect(field.type, `${c.id}.${field.key}`).toBe("public");
        }
      }
    }
  });

  it("buildRegistry builds a table by id; a duplicate id throws", () => {
    const reg = buildRegistry([evmLike]);
    expect(getConnector(reg, "evm-like")?.id).toBe("evm-like");
    expect(getConnector(reg, "nope")).toBeUndefined();
    expect(() => buildRegistry([evmLike, evmLike])).toThrow(/duplicate/);
  });

  it("selectProvider takes the first eligible one (defaultEnabled !== false)", () => {
    const providers = evmLike.balance.providers;
    expect(selectProvider(evmLike)?.id).toBe("demo");

    // A manifest with defaultEnabled:false first and true later; asserts the disabled one is skipped.
    const twoProv = {
      ...evmLike,
      balance: {
        ...evmLike.balance,
        providers: [
          { ...providers[0], id: "off", defaultEnabled: false },
          { ...providers[0], id: "on" },
        ],
      },
    };
    expect(selectProvider(twoProv)?.id).toBe("on");
  });
});

describe("real registry: evm's data sources", () => {
  it("evm uses rabby by default; zerion is registered but does not take part in fetching", () => {
    // Switching evm's default source to rabby (no key, all chains at once) is deliberate; reordering providers or dropping
    // zerion's defaultEnabled turns this red.
    const evm = getConnector(registry, "evm");
    expect(evm).toBeDefined();
    expect(selectProvider(evm!)?.id).toBe("rabby");
    expect(evm?.balance.providers.map((p) => p.id)).toEqual(["rabby", "zerion"]);
    expect(evm?.balance.providers.find((p) => p.id === "zerion")?.defaultEnabled).toBe(false);
  });
});

describe("address creds", () => {
  // Runs before any fetch; the format is left to the upstream, so only non-empty.
  describe("address creds", () => {
    it("accepts a non-empty address (after trim)", async () => {
      await expect(validateCredentials(addressCreds, { address: " abc " })).resolves.toEqual({
        address: "abc",
      });
    });

    it("rejects an empty / missing address", async () => {
      await expect(validateCredentials(addressCreds, { address: "  " })).rejects.toThrow(/address/);
      await expect(validateCredentials(addressCreds, {})).rejects.toThrow(/address/);
    });
  });
});

describe("bitcoin creds", () => {
  const ADDR = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
  const ZPUB84 =
    "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";

  describe("addressOrXpub validation (account.creds validator)", () => {
    const accept = (id: string, extra: Record<string, string> = {}) =>
      validateCredentials(bitcoinAccountCreds, { addressOrXpub: id, ...extra });
    const reject = (id: string) => expect(accept(id)).rejects.toThrow(/addressOrXpub/);

    it("accepts addresses + xpub/ypub/zpub; scriptType optional", async () => {
      await expect(accept("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")).resolves.toBeDefined();
      await expect(accept("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq")).resolves.toBeDefined();
      await expect(accept(ZPUB84)).resolves.toBeDefined();
      await expect(accept(ADDR, { scriptType: "taproot" })).resolves.toBeDefined();
    });

    it("rejects EVM 0x / junk", async () => {
      await reject("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045");
      await reject("not-an-address");
    });

    it("rejects a well-shaped address or xpub whose checksum fails", async () => {
      // One character changed from the accepted ones above.
      await reject("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb");
      await reject("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdr");
      await reject(`${ZPUB84.slice(0, -1)}t`);
    });
  });
});
