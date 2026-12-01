import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { signRabbyRequest } from "../../../src/balance/rabby/sign";

// The real signer: the vendored bundle must evaluate on Node (it compiles its own wasm) and sign.
// Every other test fakes `RabbySigner`, so this is the only place a broken vendor file shows.
describe("vendored rabby signer on Node", () => {
  it("loads and returns the full set of signing headers", async () => {
    const headers = await Effect.runPromise(
      signRabbyRequest("GET", "/v1/user/total_balance", { id: "0xabc" }),
    );
    expect(Object.keys(headers).sort()).toEqual([
      "X-Api-Nonce",
      "X-Api-Sign",
      "X-Api-Ts",
      "X-Api-Ver",
      "X-Client",
      "X-Version",
    ]);
    expect(headers["X-Api-Sign"]).toMatch(/^[0-9a-f]{64}$/);
    expect(headers["X-Api-Nonce"]).toMatch(/^n_/);
  });

  it("signs what it is given: other params, another signature", async () => {
    const sign = (id: string) =>
      Effect.runPromise(signRabbyRequest("GET", "/v1/user/total_balance", { id }));
    const [a, b] = await Promise.all([sign("0xabc"), sign("0xdef")]);
    expect(a["X-Api-Sign"]).not.toBe(b["X-Api-Sign"]);
  });
});
