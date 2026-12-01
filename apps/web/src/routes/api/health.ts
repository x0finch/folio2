import { createFileRoute } from "@tanstack/react-router";
import { checkHealth } from "@/lib/server/platform/health";

// Liveness for the container and the reverse proxy: public, and says nothing but up or down.
export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: () => checkHealth(),
    },
  },
});
