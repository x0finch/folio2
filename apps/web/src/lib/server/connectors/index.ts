import { createServerFn } from "@tanstack/react-start";
import { runEffect } from "@/lib/server/runtime";
import { requireAuth } from "@/lib/server/session/require-auth";
import { handleGetConnectorCredentialSpecs, handleListConnectors } from "./read";

export const listConnectors = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleListConnectors));

export const getConnectorCredentialSpecs = createServerFn({ method: "GET" })
  .middleware([requireAuth])
  .handler(runEffect(handleGetConnectorCredentialSpecs));
