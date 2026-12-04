import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleCreateAccessToken,
  handleGetAccessTokens,
  handleRevokeAccessToken,
} from "@/lib/server/access/tokens";
import { callMcpTool, listMcpTools } from "@/lib/server/assistant/mcp-client";
import { Route as McpRoute } from "@/routes/api/mcp";
import { sql } from "../_kit/database";
import { call } from "../_kit/run";
import { seedManualAccount } from "../_kit/seed";
import { freshUser } from "../_kit/user";

describe("access/mcp", () => {
  // Folio's own MCP endpoint, reached the way an AI app reaches it: the production MCP client over
  // HTTP, with `fetch` handed to the route. What is asserted is whose data a token reads, what the
  // endpoint offers, and what is stored of a token.

  const ALICE = "access-alice";
  const BOB = "access-bob";
  const URL_ = "https://folio.example/api/mcp";

  type Handler = (ctx: { request: Request }) => Promise<Response> | Response;
  const post = (
    McpRoute as unknown as { options: { server: { handlers: Record<string, Handler> } } }
  ).options.server.handlers.POST as Handler;

  beforeEach(async () => {
    for (const user of [ALICE, BOB]) await freshUser(user);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === URL_) return post({ request });
      throw new Error(`No canned response for URL: ${request.url}`);
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const tokenFor = async (user: string, name = "Claude") =>
    (await call(user, handleCreateAccessToken({ name }))).token;

  const overview = { name: "get_overview", description: "", inputSchema: { type: "object" } };
  const read = (token: string | undefined, tool = overview, args = {}) =>
    Effect.runPromise(Effect.result(callMcpTool({ url: URL_, token }, tool, args)));

  it("a token reads its owner's portfolio and no one else's", async () => {
    await seedManualAccount(ALICE, "Alice cold storage", {
      symbol: "BTC",
      unitPrice: 50_000,
      amount: 2,
    });
    await seedManualAccount(BOB, "Bob wallet", { symbol: "ETH", unitPrice: 3_000, amount: 10 });
    const alice = await tokenFor(ALICE);
    const bob = await tokenFor(BOB);

    const tools = await Effect.runPromise(listMcpTools({ url: URL_, token: alice }));
    expect(tools.map((tool) => tool.name)).toEqual([
      "get_overview",
      "get_holdings",
      "get_history",
      "get_token_price",
      "get_period_change",
    ]);

    const holdings = { ...overview, name: "get_holdings" };
    const asAlice = await read(alice, holdings);
    const asBob = await read(bob, holdings);
    if (asAlice._tag !== "Success" || asBob._tag !== "Success") throw new Error("not answered");
    expect(JSON.parse(asAlice.success.text)).toMatchObject({
      holdings: [{ symbol: "BTC", amount: 2, value_usd: 100_000 }],
    });
    expect(asAlice.success.text).not.toContain("ETH");
    expect(JSON.parse(asBob.success.text)).toMatchObject({
      holdings: [{ symbol: "ETH", amount: 10, value_usd: 30_000 }],
    });
    expect(asBob.success.text).not.toContain("BTC");
  });

  it("offers nothing that writes, and says why a call was refused", async () => {
    const token = await tokenFor(ALICE);
    const refresh = await read(token, { ...overview, name: "refresh_holdings" });
    expect(refresh._tag).toBe("Failure");

    const bad = await read(token, { ...overview, name: "get_history" }, { range: "decade" });
    expect(bad).toMatchObject({ _tag: "Success", success: { isError: true } });
    if (bad._tag === "Success") expect(bad.success.text).toContain("invalid arguments");
  });

  it("turns away a request without a token, with an unknown one, or with a revoked one", async () => {
    const send = (authorization?: string) =>
      post({
        request: new Request(URL_, {
          method: "POST",
          headers: authorization === undefined ? {} : { authorization },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      });
    expect((await send()).status).toBe(401);
    expect((await send("Bearer folio_not-a-token")).status).toBe(401);

    const token = await tokenFor(ALICE);
    expect((await send(`Bearer ${token}`)).status).toBe(200);
    const [made] = await call(ALICE, handleGetAccessTokens());
    if (made === undefined) throw new Error("no token listed");
    await call(ALICE, handleRevokeAccessToken({ id: made.id }));
    expect((await send(`Bearer ${token}`)).status).toBe(401);
  });

  it("keeps a token's hash and last four characters, never the token", async () => {
    const token = await tokenFor(ALICE, "Desk");
    expect(token.startsWith("folio_")).toBe(true);
    const before = await call(ALICE, handleGetAccessTokens());
    expect(before).toMatchObject([{ name: "Desk", last4: token.slice(-4), lastUsedAt: null }]);
    expect(await call(BOB, handleGetAccessTokens())).toEqual([]);

    await read(token);
    const [used] = await call(ALICE, handleGetAccessTokens());
    expect(used?.lastUsedAt).not.toBeNull();
    const stored = await sql("SELECT * FROM access_tokens");
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(JSON.stringify(used)).not.toContain(token);
  });
});
