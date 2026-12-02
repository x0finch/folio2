import { Oracle } from "@folio/oracle";
import { DEFAULT_TOP_N, tokenTicket } from "@folio/oracle-basic";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { IMPORT_MAX_BYTES, IMPORT_MAX_LINE_BYTES } from "@/lib/server/io/import-data";
import { handleListTokens } from "@/lib/server/tokens/list";
import { Route as AuthRoute } from "@/routes/api/auth/$";
import { Route as ExportRoute } from "@/routes/api/export";
import { Route as ImportRoute } from "@/routes/api/import";
import { Route as TicketLogoRoute } from "@/routes/api/logo/ticket/$ticket";
import { Route as TokenLogoRoute } from "@/routes/api/logo/token/$id";
import { Route as SyncRoute } from "@/routes/api/sync";
import { sql } from "../_kit/database";
import { db } from "../_kit/db";
import { oracleDbFor } from "../_kit/db-effect";
import { clearJobs, queuedJobs } from "../_kit/ledger";
import { json, stubOutbound } from "../_kit/outbound";
import { call } from "../_kit/run";
import { appRequest, type SignedIn, signUp } from "../_kit/session";

describe("routes/api", () => {
  // HTTP contract of the `/api/export`, `/api/import`, `/api/sync` route handlers (not server fns): no login -> 401 and nothing happens;
  // identity comes only from the session cookie (real better-auth session, see `_kit/session.ts`) and data is isolated per user;
  // import outcomes map to 200 / 400 / 500 and an exported file imports into another user's empty DB;
  // sync opens a round, writes its jobs to the `jobs` table and returns the round's current state, with repeat POSTs not stacking a second round.
  // No worker runs here, so the jobs stay in the table to be looked at.

  type Handler = (ctx: { request: Request }) => Promise<Response>;
  const handler = (route: unknown, method: "GET" | "POST"): Handler =>
    (route as { options: { server: { handlers: Record<string, Handler> } } }).options.server
      .handlers[method] as Handler;

  const exportGet = handler(ExportRoute, "GET");
  const importPost = handler(ImportRoute, "POST");
  const syncPost = handler(SyncRoute, "POST");

  const ndjson = (records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

  /** Splits text into small chunks for the stream: lines span chunks and the last line has no newline, as in real uploads. */
  const chunkedBody = (text: string, size = 7): ReadableStream<Uint8Array> => {
    const bytes = new TextEncoder().encode(text);
    let at = 0;
    return new ReadableStream({
      pull(controller) {
        if (at >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(at, at + size));
        at += size;
      },
    });
  };

  const exportOf = async (who: SignedIn): Promise<string> => {
    const res = await exportGet({ request: appRequest("/api/export", {}, who) });
    return new TextDecoder().decode(await res.arrayBuffer());
  };

  let alice: SignedIn;
  let bob: SignedIn;
  beforeEach(async () => {
    await clearJobs();
    alice = await signUp("api-routes-alice@example.test");
    bob = await signUp("api-routes-bob@example.test");
  });

  describe("not logged in", () => {
    it("all three endpoints return 401 and touch nobody's data", async () => {
      await db(alice.userId).accounts.create({ connectorId: "manual", label: "A", creds: null });
      const body = ndjson([{ type: "meta", version: 4 }]);

      const res = await Promise.all([
        exportGet({ request: appRequest("/api/export") }),
        importPost({ request: appRequest("/api/import", { method: "POST", body }) }),
        syncPost({ request: appRequest("/api/sync", { method: "POST", body: "{}" }) }),
      ]);

      expect(res.map((r) => r.status)).toEqual([401, 401, 401]);
      expect(await queuedJobs()).toEqual([]);
    });

    it("a forged cookie doesn't count as logged in", async () => {
      const forged = { userId: alice.userId, cookie: "better-auth.session_token=forged.sig" };
      const res = await exportGet({ request: appRequest("/api/export", {}, forged) });
      expect(res.status).toBe(401);
    });
  });

  describe("GET /api/export", () => {
    it("returns an NDJSON attachment containing only the caller's accounts", async () => {
      await db(alice.userId).accounts.create({
        connectorId: "manual",
        label: "Alice Cash",
        creds: null,
      });
      await db(bob.userId).accounts.create({
        connectorId: "manual",
        label: "Bob Cash",
        creds: null,
      });

      const res = await exportGet({ request: appRequest("/api/export", {}, alice) });

      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/x-ndjson");
      expect(res.headers.get("content-disposition")).toContain("attachment");
      const lines = new TextDecoder()
        .decode(await res.arrayBuffer())
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; label?: string });
      expect(lines[0]?.type).toBe("meta");
      expect(lines.filter((l) => l.type === "account").map((l) => l.label)).toEqual(["Alice Cash"]);
    });
  });

  describe("POST /api/import", () => {
    it("a file exported by someone else imports into my empty DB: counts returned, rows land under me, the original owner is unaffected", async () => {
      await db(alice.userId).accounts.create({ connectorId: "manual", label: "Cash", creds: null });
      await db(alice.userId).accounts.create({
        connectorId: "evm",
        platform: "evm:1",
        label: "Wallet",
        creds: JSON.stringify({ address: "0xabc" }),
      });
      const file = await exportOf(alice);

      const res = await importPost({
        request: appRequest(
          "/api/import",
          // Strip the trailing newline: the last line is only picked up by the parse after the stream ends.
          { method: "POST", body: chunkedBody(file.trimEnd()) },
          bob,
        ),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        imported: {
          tokens: 0,
          portfolios: 1,
          accounts: 2,
          memberships: 2,
          tags: 0,
          accountTags: 0,
          snapshots: 0,
          activities: 0,
          tabPins: 0,
          settings: 0,
        },
        added: {
          tokens: 0,
          portfolios: 1,
          accounts: 2,
          memberships: 2,
          tags: 0,
          accountTags: 0,
          snapshots: 0,
          activities: 0,
          tabPins: 0,
          settings: 0,
        },
        unknown: 0,
      });
      const mine = await db(bob.userId).accounts.list();
      expect(mine.map((a) => a.label).sort()).toEqual(["Cash", "Wallet"]);
      // Public fields (address) carry over per the real field spec, so an imported wallet syncs without re-entry.
      const wallet = mine.find((a) => a.label === "Wallet");
      expect(
        JSON.parse((await db(bob.userId).accounts.getRawCreds(wallet?.id ?? "")) ?? "{}"),
      ).toEqual({ address: "0xabc" });
      expect((await db(alice.userId).accounts.list()).map((a) => a.label).sort()).toEqual([
        "Cash",
        "Wallet",
      ]);
    });

    it("not a backup, or a backup cut short -> 400 with the reason, nothing written", async () => {
      const cases = [
        ["plain text\n", "This is not a Folio backup file. Nothing was imported."],
        [
          (await exportOf(alice)).split("\n")[0],
          "This backup is incomplete (it ends early). Nothing was imported.",
        ],
      ];
      for (const [body, message] of cases) {
        const res = await importPost({
          request: appRequest("/api/import", { method: "POST", body }, bob),
        });
        expect(res.status).toBe(400);
        expect(await res.text()).toBe(message);
      }
      expect(await db(bob.userId).accounts.list()).toEqual([]);
    });

    it("?check reads the whole file and answers as an import would, writing nothing", async () => {
      await db(alice.userId).accounts.create({ connectorId: "manual", label: "Cash", creds: null });
      const file = await exportOf(alice);
      const check = (body: string) =>
        importPost({
          request: appRequest(
            "/api/import?check",
            { method: "POST", body: chunkedBody(body) },
            bob,
          ),
        });

      const ok = await check(file);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ checked: true });
      const cut = await check(file.slice(0, -20));
      expect(cut.status).toBe(400);
      expect(await cut.text()).toBe(
        "This backup is incomplete (it ends early). Nothing was imported.",
      );
      expect(await db(bob.userId).accounts.list()).toEqual([]);
    });

    it("the DB write step blows up -> 500, internal error not returned to the client, nothing written", async () => {
      const meta = (await exportOf(alice)).split("\n")[0];
      // Decodes, but the bigint column refuses a fractional millisecond.
      const body = [
        meta,
        JSON.stringify({ type: "account", id: "a1", connectorId: "manual", label: "M" }),
        JSON.stringify({
          type: "snapshot",
          accountId: "a1",
          takenAt: 1.5,
          totalUsd: 1,
          balances: [],
        }),
        JSON.stringify({ type: "end", counts: { account: 1, snapshot: 1 } }),
      ].join("\n");

      const res = await importPost({
        request: appRequest("/api/import", { method: "POST", body }, bob),
      });

      expect(res.status).toBe(500);
      expect(await res.text()).toBe("import failed. Nothing was imported.");
      // The account line before the failing one is rolled back with it.
      expect(await db(bob.userId).accounts.list()).toEqual([]);
    });

    it("a declared size over the cap -> 413 before the body is read", async () => {
      const request = appRequest(
        "/api/import",
        {
          method: "POST",
          body: chunkedBody("{}"),
          headers: { "content-length": String(IMPORT_MAX_BYTES + 1) },
        },
        bob,
      );

      const res = await importPost({ request });

      expect(res.status).toBe(413);
      expect(await res.text()).toBe(
        "file too large: imports are limited to 64 MB. Nothing was imported.",
      );
      expect(request.bodyUsed).toBe(false);
    });

    it("a stream that runs past the total cap -> 413 with the reason, nothing past the cap is read", async () => {
      const meta = new TextEncoder().encode(`${(await exportOf(alice)).split("\n")[0]}\n`);
      // 1 MiB of blank lines: each parses to nothing, so only the byte count matters.
      const blank = new TextEncoder().encode(`${" ".repeat(1023)}\n`.repeat(1024));
      const blanksToCap = IMPORT_MAX_BYTES / blank.byteLength;
      let pulls = 0;
      // Two chunks past the cap, then the end: without the cap this imports nothing and answers 200.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls > blanksToCap + 3) return controller.close();
          controller.enqueue(pulls === 1 ? meta : blank);
        },
      });

      const res = await importPost({
        request: appRequest("/api/import", { method: "POST", body }, bob),
      });

      expect(res.status).toBe(413);
      expect(await res.text()).toBe(
        "file too large: imports are limited to 64 MB. Nothing was imported.",
      );
      // Stopped at the first chunk over the cap, before the stream's end.
      expect(pulls).toBeLessThanOrEqual(blanksToCap + 2);
    });

    it("one line over the line cap in the middle -> 413 with the reason, nothing written", async () => {
      const meta = (await exportOf(alice)).split("\n")[0];
      // Valid, and ahead of the over-long line: an import that wrote as it read would store it.
      const before = JSON.stringify({
        type: "account",
        id: "a0",
        connectorId: "manual",
        label: "M",
      });
      const huge = JSON.stringify({
        type: "account",
        id: "a1",
        connectorId: "manual",
        label: "x".repeat(IMPORT_MAX_LINE_BYTES),
      });

      const res = await importPost({
        request: appRequest(
          "/api/import",
          { method: "POST", body: chunkedBody(`${meta}\n${before}\n${huge}\n{}`, 64 * 1024) },
          bob,
        ),
      });

      expect(res.status).toBe(413);
      expect(await res.text()).toBe(
        "a line is longer than 1 MB: is this a Folio export? Nothing was imported.",
      );
      expect(await db(bob.userId).accounts.list()).toEqual([]);

      // The whole over-long line, its newline and the next line arrive in one chunk.
      const oneChunk = await importPost({
        request: appRequest(
          "/api/import",
          { method: "POST", body: chunkedBody(`${meta}\n${before}\n${huge}\n{}`, 4 * 1024 * 1024) },
          bob,
        ),
      });
      expect(oneChunk.status).toBe(413);
      expect(await db(bob.userId).accounts.list()).toEqual([]);
    });

    it("no request body -> 400", async () => {
      const res = await importPost({
        request: appRequest("/api/import", { method: "POST" }, bob),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /api/sync", () => {
    const seedWallet = (who: SignedIn) =>
      db(who.userId).accounts.create({
        connectorId: "evm",
        platform: "evm:1",
        label: "Wallet",
        creds: JSON.stringify({ address: "0xabc" }),
      });

    it("opens a round: returns the round's current state (uncacheable), one sync-round job for it", async () => {
      const wallet = await seedWallet(alice);
      await seedWallet(bob);

      // A bad JSON body falls back to the default (default portfolio, manual full), not a 400.
      const res = await syncPost({
        request: appRequest("/api/sync", { method: "POST", body: "{not json" }, alice),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const view = (await res.json()) as {
        roundId: string;
        state: string;
        total: number;
        statuses: Record<string, string>;
      };
      expect(view.state).toBe("running");
      expect(view.statuses).toEqual({ [wallet.id]: "pending" });
      const syncJobs = (await queuedJobs()).filter((job) => job.kind === "sync-round");
      expect(syncJobs).toEqual([
        {
          kind: "sync-round",
          userId: alice.userId,
          portfolioId: expect.any(String),
          roundId: view.roundId,
        },
      ]);
    });
  });

  describe("/api/auth", () => {
    it("sign-in session lasts 7 days; a revoked session survives in the cookie cache for at most 5 minutes", async () => {
      const res = await handler(
        AuthRoute,
        "POST",
      )({
        request: appRequest("/api/auth/sign-in/email", {
          method: "POST",
          headers: { origin: "http://localhost:3000", "content-type": "application/json" },
          body: JSON.stringify({
            email: "api-routes-alice@example.test",
            password: "test-password-123",
          }),
        }),
      });
      expect(res.status).toBe(200);
      const { user } = (await res.json()) as { user: { id: string } };

      const lifetimes = await sql<{ lifetime_s: number }>(
        'SELECT EXTRACT(EPOCH FROM expires_at - created_at)::int AS lifetime_s FROM "session" WHERE user_id = ?',
        user.id,
      );
      expect(lifetimes.map((r) => r.lifetime_s)).toEqual([604_800, 604_800]);
      const cached = res.headers.getSetCookie().find((c) => c.includes("session_data="));
      expect(cached).toMatch(/Max-Age=300(;|$)/);
    });

    it("passkey registration: binds the passkey to BETTER_AUTH_URL's host and asks for user verification", async () => {
      const authGet = handler(AuthRoute, "GET");
      const res = await authGet({
        request: appRequest("/api/auth/passkey/generate-register-options", {}, alice),
      });

      expect(res.status).toBe(200);
      const options = (await res.json()) as {
        rp: { id: string; name: string };
        authenticatorSelection: { userVerification: string };
      };
      expect(options.rp).toEqual({ id: "localhost", name: "Folio" });
      expect(options.authenticatorSelection.userVerification).toBe("required");
    });
  });

  describe("GET /api/logo/token/:id", () => {
    const logoGet = (
      TokenLogoRoute as unknown as {
        options: { server: { handlers: { GET: (ctx: object) => Promise<Response> } } };
      }
    ).options.server.handlers.GET;
    const logoOf = (id: string, who?: SignedIn) =>
      logoGet({ params: { id }, request: appRequest(`/api/logo/token/${id}`, {}, who) });

    it("only the token's owner gets its logo, kept out of shared caches; anyone else gets the unknown-id 404", async () => {
      const id = await oracleDbFor(alice.userId).tokens.create(
        { symbol: "ABC", providerLogo: "data:image/png;base64,iVBORw0KGgo=" },
        [],
      );

      const mine = await logoOf(id, alice);
      expect(mine.status).toBe(200);
      expect(mine.headers.get("cache-control")).toMatch(/^private,/);

      const unknown = await logoOf("no-such-token", alice);
      const theirs = await logoOf(id, bob);
      const anonymous = await logoOf(id);
      for (const res of [theirs, anonymous]) {
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe(unknown.headers.get("cache-control"));
      }
    });
  });

  describe("GET /api/logo/ticket/:ticket (token picker logos)", () => {
    const logoGet = (
      TicketLogoRoute as unknown as {
        options: { server: { handlers: { GET: (ctx: object) => Promise<Response> } } };
      }
    ).options.server.handlers.GET;
    const logoOf = (url: string, who?: SignedIn) =>
      logoGet({
        params: { ticket: decodeURIComponent(url.split("/").at(-1) ?? "") },
        request: appRequest(url, {}, who),
      });
    const png = () =>
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });

    it("a search result's logo is fetched by the server, never by the browser; anonymous gets 404", async () => {
      const image = "https://coin-images.coingecko.com/coins/images/99/large/pepe-route.png";
      const outbound = stubOutbound([
        [
          "/search",
          () =>
            json({
              coins: [
                {
                  id: "pepe-route",
                  symbol: "pepe",
                  name: "Pepe",
                  market_cap_rank: 40,
                  thumb: image,
                  large: image,
                },
              ],
            }),
        ],
        [image, png],
      ]);

      const [pepe] = await call(alice.userId, handleListTokens({ query: "pepe-route-only" }));
      expect(pepe.logo).toMatch(/^\/api\/logo\/ticket\//);

      const res = await logoOf(pepe.logo as string, alice);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("cache-control")).toMatch(/^private,/);
      expect(outbound.calls).toContain(image);

      expect((await logoOf(pepe.logo as string)).status).toBe(404);
    });

    it("a catalogue logo this process never handed out (a restart) is still found", async () => {
      const image = "https://coin-images.coingecko.com/coins/images/1/large/bitcoin-restart.png";
      stubOutbound([
        [
          "/coins/markets",
          () =>
            json([
              {
                id: "bitcoin",
                symbol: "btc",
                name: "Bitcoin",
                image,
                current_price: 1,
                market_cap_rank: 1,
              },
            ]),
        ],
        [image, png],
      ]);
      const [btc] = await call(
        alice.userId,
        Effect.flatMap(Oracle, (o) => o.tokens.topTokens(DEFAULT_TOP_N)),
      );
      const ticket = tokenTicket.encode(btc.ref);

      const res = await logoOf(`/api/logo/ticket/${ticket}`, alice);

      expect(res.status).toBe(200);
    });
  });
});
