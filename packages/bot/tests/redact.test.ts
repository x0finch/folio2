import { describe, expect, it } from "vitest";
import { redactSecrets, SECRET_REMOVED } from "../src/capabilities/redact";

const HEX_32 = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
const TX_HASH = "0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060";
const BTC_TXID = "f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16";
const ADDRESS = "0x52908400098527886E0F7030069857D2E4169EE7";
const XPUB =
  "xpub6CUGRUonZSQ4TWtTMmzXdrXDtypWKiKrhko4egpiMZbpiaQL2jkwSB1icqYh2cfDfVxdx4df189oLKnC5fSwqPfgyP3hooxujYzAu3fDVmz";
const BASE64_KEY = "kq3Lw9ZpVt2Rx8YmN4bCd7Fh0Gj+Ue6S/Ta1Wo5Ei==";
const GONE = SECRET_REMOVED;

describe("redactSecrets", () => {
  it.each([
    ["key=value pairs", `key=Q7hxk29fLmZ secret=${HEX_32}`, `key=${GONE} secret=${GONE}`],
    ["a token after a colon", "token: ab12cd34ef", `token: ${GONE}`],
    ["a password after a space", "password hunter22", `password ${GONE}`],
    ["apikey run together", "apikey=Zx81kLq0", `apikey=${GONE}`],
    ["passphrase is", "my passphrase is tr0ub4dor", `my passphrase is ${GONE}`],
    ["密钥 with a full-width colon", "密钥：Ab12Cd34Ef", `密钥：${GONE}`],
    ["密码 after a space", "密码 x9y8z7w6", `密码 ${GONE}`],
    ["口令是", "口令是 q1w2e3r4", `口令是 ${GONE}`],
    ["a bare long hex value", `use ${HEX_32} for it`, `use ${GONE} for it`],
    ["a bare 64-hex value", `here: ${BTC_TXID}`, `here: ${GONE}`],
    ["a private key after key is", `My key is ${TX_HASH}`, `My key is ${GONE}`],
    ["a bare base64-like value", `paste ${BASE64_KEY} please`, `paste ${GONE} please`],
  ])("removes %s", (_what, text, expected) => {
    expect(redactSecrets(text).text).toBe(expected);
  });

  it.each([
    ["an address", `send to ${ADDRESS} today`],
    ["a transaction hash", `the tx ${TX_HASH} failed`],
    ["a bare txid named as one", `txid ${BTC_TXID} confirmed`],
    ["a bech32 address", "my key wallet is bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq"],
    ["a legacy base58 address", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa holds 50 BTC"],
    ["a Solana address", "sol at 7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV"],
    ["an xpub", `watch ${XPUB}`],
    ["an xpub after key", `key: ${XPUB}`],
    ["ordinary words after key", "the key point is the token price"],
    ["a token symbol", "token: USDC, amount 12345678"],
    ["numbers", "I bought 123456789012345678901234567890 sats at 64000.50"],
    ["a URL path", "see https://example.com/api/v1/users/AbcDef12/orders/Xy9876Zw"],
    ["a password mentioned", "Owner never wants to be asked for a password."],
  ])("keeps %s", (_what, text) => {
    expect(redactSecrets(text)).toEqual({ text, removed: 0 });
  });
});
