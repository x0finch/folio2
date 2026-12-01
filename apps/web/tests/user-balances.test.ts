import type { BalanceRawRow } from "@folio/db";
import { describe, expect, it } from "vitest";
import type { BalanceLike } from "@/lib/core/token-model";
import { refreshableTokenIds, userDisplayBalances } from "@/lib/core/token-model";

const snap = (accountId: string, tokenIds: string[], amount = 1, usdValue = 5): BalanceRawRow[] =>
  tokenIds.map((tokenId, i) => [
    accountId,
    `${accountId}-${i}`,
    amount,
    usdValue,
    "spot",
    null,
    "evm:1",
    tokenId,
    null,
  ]);

const manual = (tokenId: string): BalanceLike => ({ kind: "spot", tokenId });

describe("userDisplayBalances", () => {
  it("merges snapshot balances with synthesized manual balances (both present)", () => {
    const out = userDisplayBalances(
      [...snap("cex", ["tk-btc"]), ...snap("wallet", ["tk-eth"])],
      [manual("tk-sol")],
    );
    expect(out.map((b) => b.tokenId)).toEqual(["tk-btc", "tk-eth", "tk-sol"]);
    expect(out[0]).toEqual({ kind: "spot", usdValue: 5, platform: "evm:1", tokenId: "tk-btc" });
  });

  it("no manual: snapshot balances only", () => {
    const out = userDisplayBalances(snap("cex", ["tk-btc"]), []);
    expect(out.map((b) => b.tokenId)).toEqual(["tk-btc"]);
  });

  it("manual-only user (no snapshot): set still contains manual (reachable by the refresh gate, so no idle refresh)", () => {
    const out = userDisplayBalances([], [manual("tk-eth")]);
    expect(out.map((b) => b.tokenId)).toEqual(["tk-eth"]);
  });

  it("a held amount valued at $0 has no value yet (null), so the refresh gate keeps it", () => {
    const [unpriced] = userDisplayBalances(snap("btc", ["tk-btc"], 0.5, 0), []);
    expect(unpriced.usdValue).toBeNull();
    expect(refreshableTokenIds([unpriced])).toEqual(["tk-btc"]);
  });

  it("a zero amount at $0 stays $0 (dust, not unpriced)", () => {
    const [empty] = userDisplayBalances(snap("btc", ["tk-btc"], 0, 0), []);
    expect(empty.usdValue).toBe(0);
    expect(refreshableTokenIds([empty])).toEqual([]);
  });
});
