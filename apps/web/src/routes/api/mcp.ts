import { createFileRoute } from "@tanstack/react-router";
import { handleMcpPost } from "@/lib/server/access/mcp-http";

const NO_STREAM = () =>
  new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });

// Folio's MCP endpoint, for AI apps the owner gave an access token. It answers each POST with JSON
// and keeps no session, so there is no stream to open and none to close.
export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      POST: ({ request }: { request: Request }) => handleMcpPost(request),
      GET: NO_STREAM,
      DELETE: NO_STREAM,
    },
  },
});
