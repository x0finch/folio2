import { serverFn } from "@/lib/server/server-fn";
import { ConnectorRegistry } from "./registry";

// connectorId -> {label, logo}, consumed by `connectorCatalogQuery`.
export const handleListConnectors = serverFn("listConnectors")(function* () {
  return (yield* ConnectorRegistry).catalog;
});

// Per-connector account input specs, used to build entry / completion forms dynamically.
export const handleGetConnectorCredentialSpecs = serverFn("getConnectorCredentialSpecs")(
  function* () {
    return (yield* ConnectorRegistry).specs;
  },
);
