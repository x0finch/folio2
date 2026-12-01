import { createFileRoute } from "@tanstack/react-router";

// Lazy import: the passkey-enabled auth instance is heavy, so it loads with the first /api/auth request.
const handle = async (request: Request) => {
  const { getAuth } = await import("@/lib/server/session/auth");
  return getAuth().handler(request);
};

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => handle(request),
      POST: ({ request }: { request: Request }) => handle(request),
    },
  },
});
