import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "../_kit/database";
import { json, stubOutbound } from "../_kit/outbound";
import { consumeJob } from "../_kit/queue";

// The `ref-index` job: one run fetches the upstream coin list and makes `global_token_ref_index` equal to it.

const PLATFORMS = [
  { id: "ethereum", chain_identifier: 1 },
  { id: "polygon-pos", chain_identifier: 137 },
];
const hex = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const coins = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `coin-${i}`,
    platforms: { ethereum: hex(i * 2 + 1), "polygon-pos": hex(i * 2 + 2) },
  }));

const upstream = (list: unknown, status = 200) =>
  stubOutbound([
    ["/coins/list", () => (status === 200 ? json(list) : new Response("nope", { status }))],
    ["/asset_platforms", () => json(PLATFORMS)],
  ]);

const stored = () =>
  sql<{ chainRef: string; name: string }>(
    'SELECT chain_ref AS "chainRef", upstream_local_name AS name FROM global_token_ref_index ORDER BY chain_ref',
  );

describe("jobs/ref-index", () => {
  beforeEach(async () => {
    await sql("DELETE FROM global_token_ref_index");
  });

  it("first run fills the table: one row per coin per chain; acked", async () => {
    upstream(coins(3));
    const state = await consumeJob({ kind: "ref-index" });

    expect(state).toEqual({ acked: true, retried: false });
    const rows = await stored();
    expect(rows).toHaveLength(6);
    expect(rows).toContainEqual({ chainRef: `evm:1/contract:${hex(1)}`, name: "issued:coin-0" });
    expect(rows).toContainEqual({ chainRef: `evm:137/contract:${hex(2)}`, name: "issued:coin-0" });
  });

  it("a later run converges on the new list: renamed coin updated, dropped coin removed, the rest untouched", async () => {
    upstream(coins(3));
    await consumeJob({ kind: "ref-index" });

    const next = coins(2);
    next[0] = { ...next[0], id: "coin-0-renamed" } as (typeof next)[number];
    upstream(next);
    expect(await consumeJob({ kind: "ref-index" })).toEqual({ acked: true, retried: false });

    const rows = await stored();
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.name === "issued:coin-0-renamed")).toHaveLength(2);
    expect(rows.some((r) => r.name === "issued:coin-2")).toBe(false);
  });

  it("upstream down: the job fails for a retry and the table keeps what it had", async () => {
    upstream(coins(2));
    await consumeJob({ kind: "ref-index" });
    const before = await stored();

    upstream(null, 503);
    const state = await consumeJob({ kind: "ref-index" });

    expect(state).toEqual({ acked: false, retried: true });
    expect(await stored()).toEqual(before);
  });
});
