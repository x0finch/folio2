import { ping } from "@folio/db";
import { getLogger } from "@logtape/logtape";
import { databaseConnection } from "./database";

const log = getLogger(["folio", "web", "health"]);

/** 200 when the database answers a round trip, 503 otherwise. The reason goes to the log, not the response. */
export async function checkHealth(): Promise<Response> {
  try {
    await ping(databaseConnection());
    return Response.json({ status: "ok" });
  } catch (err) {
    log.error("health check failed", { error: err instanceof Error ? err.message : String(err) });
    return Response.json({ status: "unavailable" }, { status: 503 });
  }
}
