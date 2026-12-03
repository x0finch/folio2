import { getLogger } from "@logtape/logtape";
import { createFileRoute } from "@tanstack/react-router";
import { assistantExport } from "@/lib/server/assistant/control";
import { runForUser } from "@/lib/server/runtime";
import { requireUserId } from "@/lib/server/session/route-auth";

const log = getLogger(["folio", "web", "assistant"]);

// Everything the assistant keeps for this user, as one downloadable file. Separate from Folio's own
// export, which leaves the assistant out.
export const Route = createFileRoute("/api/assistant-export")({
  server: {
    handlers: {
      GET: async ({ request }: { request: Request }) => {
        const userId = await requireUserId(request);
        if (userId instanceof Response) return userId;
        const file = await runForUser(userId, assistantExport);
        log.info("assistant export", {
          userId,
          runs: file.runs.length,
          memories: file.memories.length,
        });
        return new Response(JSON.stringify(file, null, 2), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": 'attachment; filename="folio-assistant.json"',
            "cache-control": "no-store",
          },
        });
      },
    },
  },
});
