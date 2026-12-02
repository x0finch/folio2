import { getLogger } from "@logtape/logtape";
import { createFileRoute } from "@tanstack/react-router";
import { NOT_A_BACKUP } from "@/lib/server/io/import";
import {
  IMPORT_MAX_BYTES,
  type ImportResult,
  ImportTooLarge,
  importData,
} from "@/lib/server/io/import-data";
import { runForUser } from "@/lib/server/runtime";
import { requireUserId } from "@/lib/server/session/route-auth";

const log = getLogger(["folio", "web", "import"]);

// An import lands whole or not at all, so every refusal and failure says the user's data is as it was.
const refuse = (reason: string, status: number) =>
  new Response(`${/[.?!]$/.test(reason) ? reason : `${reason}.`} Nothing was imported.`, {
    status,
  });

export const Route = createFileRoute("/api/import")({
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }) => {
        const userId = await requireUserId(request);
        if (userId instanceof Response) {
          log.warning("import unauthorized");
          return userId;
        }
        // A declared size over the cap is refused before a byte is read; the stream is capped too,
        // since the header is optional and can lie.
        if (Number(request.headers.get("content-length")) > IMPORT_MAX_BYTES) {
          log.warning("import refused", { userId, limit: "file" });
          return refuse(new ImportTooLarge({ limit: "file" }).message, 413);
        }
        const reader = request.body?.getReader();
        if (!reader) return refuse(NOT_A_BACKUP, 400);
        const mode = new URL(request.url).searchParams.has("check") ? "check" : "write";

        const outcome = await runForUser(userId, importData(reader, mode));
        if (outcome.kind === "too-large") {
          log.warning("import refused", { userId, error: outcome.message });
          return refuse(outcome.message, 413);
        }
        if (outcome.kind === "rejected") {
          log.warning("import rejected", { userId, error: outcome.message });
          return refuse(outcome.message, 400);
        }
        if (outcome.kind === "failed") {
          log.error("import failed", { userId, error: outcome.message });
          return refuse("import failed", 500);
        }
        if (mode === "check") return Response.json({ checked: true });
        log.info("import complete", { userId, ...outcome.counts, unknown: outcome.unknown });
        return Response.json({
          imported: outcome.counts,
          added: outcome.added,
          unknown: outcome.unknown,
        } satisfies ImportResult);
      },
    },
  },
});
