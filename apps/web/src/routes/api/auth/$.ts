import { createFileRoute } from "@tanstack/react-router";
import { getAuth } from "@/lib/server/session/auth";

const handle = (request: Request) => getAuth().handler(request);

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => handle(request),
      POST: ({ request }: { request: Request }) => handle(request),
    },
  },
});
