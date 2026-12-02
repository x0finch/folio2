import { connectPostgres } from "@folio/db";
import { afterEach, describe, expect, it } from "vitest";
import { attachDatabase, databaseConnection } from "@/lib/server/platform/database";
import { Route } from "@/routes/api/health";
import "../_kit/database";

describe("routes/health", () => {
  const get = (
    Route as unknown as { options: { server: { handlers: { GET: () => Promise<Response> } } } }
  ).options.server.handlers.GET;

  const working = databaseConnection();

  afterEach(() => {
    attachDatabase(working);
  });

  describe("GET /api/health", () => {
    it("200 when the database answers", async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    });

    it("503 when it does not, without saying why", async () => {
      const unreachable = connectPostgres("postgres://folio:pw-in-url@127.0.0.1:1/folio");
      attachDatabase(unreachable);
      try {
        const res = await get();
        expect(res.status).toBe(503);
        const body = await res.text();
        expect(JSON.parse(body)).toEqual({ status: "unavailable" });
        expect(body).not.toContain("127.0.0.1");
      } finally {
        await unreachable.close();
      }
    });
  });
});
