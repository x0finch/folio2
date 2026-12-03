import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateSecret } from "@folio/connectors-basic";
import { describe, expect, it } from "vitest";
import {
  carryOverCreds,
  credsComplete,
  type InputSpec,
  openCreds,
  publicValues,
  readStoredCreds,
  SEMI_PREFIX,
  safeView,
  sealCreds,
} from "@/lib/server/creds";

const key = generateSecret();

// Field specs in the credentialSpecs() shape: key + type + label, no validator.
const okx: InputSpec[] = [
  { key: "apiKey", type: "semi", label: "API Key" },
  { key: "secret", type: "secret", label: "API Secret" },
  { key: "passphrase", type: "secret", label: "Passphrase" },
];
const onchain: InputSpec[] = [{ key: "address", type: "public", label: "EVM Address" }];

describe("sealCreds / openCreds", () => {
  it("encrypts only secret fields; public/semi stay plaintext; round-trips", async () => {
    const values = { apiKey: "KEY123", secret: "SIGN", passphrase: "PASS" };
    const sealed = await sealCreds(okx, values, key);
    expect(sealed.apiKey).toBe("KEY123"); // semi stays plaintext
    expect(sealed.secret).not.toBe("SIGN"); // secret is ciphertext
    expect(sealed.passphrase).not.toBe("PASS");
    expect(await openCreds(okx, sealed, key)).toEqual(values); // round-trips
  });

  it("public field stays plaintext", async () => {
    const sealed = await sealCreds(onchain, { address: "0xabc" }, key);
    expect(sealed).toEqual({ address: "0xabc" });
    expect(await openCreds(onchain, sealed, key)).toEqual({ address: "0xabc" });
  });
});

// Guard: secrets are opened only where they are about to be used, never by a reader of the account.
describe("where secrets are decrypted", () => {
  const SRC = join(import.meta.dirname, "../src");
  const DECRYPTS = /\b(openCreds|decrypt)\(/;
  const ALLOWED = [
    "lib/server/creds.ts", // defines openCreds
    "lib/server/sync/deps.ts", // a sync fetch
    "lib/server/accounts/credentials.ts", // the liveness probe of a creds update
    "lib/server/assistant/model-keys.ts", // model keys, not account creds
    "lib/server/assistant/channel-port.ts", // a channel secret, opened to send, not account creds
    "lib/server/assistant/mcp.ts", // an MCP server's token, opened to call it, not account creds
  ];

  it("only a sync fetch or a liveness probe opens account creds", () => {
    const offenders = readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => DECRYPTS.test(readFileSync(join(SRC, file), "utf8")))
      .sort();
    expect(offenders).toEqual([...ALLOWED].sort());
  });
});

describe("safeView (export / hint projection)", () => {
  it("keeps public whole, masks semi, drops secret", async () => {
    const sealed = await sealCreds(
      okx,
      { apiKey: "ABCD1234WXYZ5678", secret: "S", passphrase: "P" },
      key,
    );
    expect(safeView(okx, sealed)).toEqual({ apiKey: "ABCD…5678" }); // no secret/passphrase
  });

  it("passes through a semi_ placeholder (imported needs-creds account)", () => {
    const stored = { [`${SEMI_PREFIX}apiKey`]: "ABCD…5678" };
    expect(safeView(okx, stored)).toEqual({ apiKey: "ABCD…5678" });
  });
});

describe("credsComplete (needs-credentials)", () => {
  it("true when every non-public field has a real value", async () => {
    const sealed = await sealCreds(okx, { apiKey: "K", secret: "S", passphrase: "P" }, key);
    expect(credsComplete(okx, sealed)).toBe(true);
    expect(credsComplete(onchain, { address: "0xabc" })).toBe(true); // public only
    expect(credsComplete([], {})).toBe(true); // manual has no inputs
  });

  it("false when a semi_ placeholder or a secret field is missing (imported)", () => {
    expect(credsComplete(okx, { [`${SEMI_PREFIX}apiKey`]: "ABCD…5678" })).toBe(false); // placeholder, no real value
    expect(credsComplete(okx, { apiKey: "K", secret: "S" })).toBe(false); // passphrase missing
  });

  it("false when a required public field is missing (an import without it)", () => {
    expect(credsComplete(onchain, {})).toBe(false);
  });

  it("an optional field the connector needs counts as required", () => {
    const specs: InputSpec[] = [
      { key: "config", type: "public", label: "Config" },
      { key: "apiKey", type: "secret", label: "Key", optional: true },
    ];
    const needsKey = () => ["apiKey"];
    expect(credsComplete(specs, { config: "{}" })).toBe(true);
    expect(credsComplete(specs, { config: "{}" }, needsKey)).toBe(false);
    expect(credsComplete(specs, { config: "{}", apiKey: "sealed" }, needsKey)).toBe(true);
  });

  it("`needs` sees only the public creds", () => {
    const specs: InputSpec[] = [
      { key: "config", type: "public", label: "Config" },
      { key: "apiKey", type: "secret", label: "Key", optional: true },
    ];
    const seen: Record<string, string>[] = [];
    credsComplete(specs, { config: "{}", apiKey: "sealed" }, (pub) => {
      seen.push(pub);
      return [];
    });
    expect(seen).toEqual([{ config: "{}" }]);
  });
});

describe("carryOverCreds (a creds update)", () => {
  const stored = {
    address: "0xold",
    apiKey: "KEEPME",
    secret: "ciphertext",
    [`${SEMI_PREFIX}apiKey`]: "AB…YZ",
  };
  const specs: InputSpec[] = [{ key: "address", type: "public", label: "A" }, ...okx];

  it("keeps stored non-public fields that weren't given, while allowed", () => {
    const next = carryOverCreds(specs, stored, { address: "0xnew", passphrase: "new" }, true);
    expect(next).toEqual({
      address: "0xnew",
      passphrase: "new",
      apiKey: "KEEPME",
      secret: "ciphertext",
      [`${SEMI_PREFIX}apiKey`]: "AB…YZ",
    });
  });

  it("a given field replaces the stored one and its placeholder", () => {
    const next = carryOverCreds(specs, stored, { apiKey: "NEW" }, true);
    expect(next.apiKey).toBe("NEW");
    expect(next[`${SEMI_PREFIX}apiKey`]).toBeUndefined();
  });

  it("drops every stored non-public field when not allowed", () => {
    expect(carryOverCreds(specs, stored, { address: "0xnew" }, false)).toEqual({
      address: "0xnew",
    });
  });

  it("never carries public fields: the caller passes those in", () => {
    expect(carryOverCreds(specs, stored, {}, true).address).toBeUndefined();
    expect(publicValues(specs, stored)).toEqual({ address: "0xold" });
  });
});

describe("readStoredCreds", () => {
  it('null / empty string (never filled in): empty map, not null: "not filled" and "broken" are different things', () => {
    expect(readStoredCreds(null)).toEqual({});
    expect(readStoredCreds(undefined)).toEqual({});
    expect(readStoredCreds("")).toEqual({});
  });

  it("unparsable JSON: null, no throw", () => {
    expect(readStoredCreds("{这不是 JSON")).toBeNull();
    expect(readStoredCreds("{")).toBeNull();
  });

  it("valid JSON that is not an object: also counts as unparsable", () => {
    expect(readStoredCreds('"就是个字符串"')).toBeNull();
    expect(readStoredCreds("123")).toBeNull();
    expect(readStoredCreds("null")).toBeNull();
    expect(readStoredCreds("[]")).toBeNull();
  });
});
