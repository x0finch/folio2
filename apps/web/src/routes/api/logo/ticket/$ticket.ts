import { createFileRoute } from "@tanstack/react-router";
import { pickerLogo } from "@/lib/server/logos/picker";
import { serveLogo } from "@/lib/server/logos/serve";
import { runForUser } from "@/lib/server/runtime";
import { userIdOf } from "@/lib/server/session/route-auth";

export const Route = createFileRoute("/api/logo/ticket/$ticket")({
  server: {
    handlers: {
      GET: async ({ params, request }: { params: { ticket: string }; request: Request }) => {
        const userId = await userIdOf(request);
        if (!userId) {
          return serveLogo(async () => undefined, { private: true });
        }
        return runForUser(userId, pickerLogo(params.ticket));
      },
    },
  },
});
