import { parseTokenRef } from "@folio/oracle-ref";

// Platform = the tokenRef namer: balance upstreams name a ref after where they found the balance (the chain,
// or the venue for CEX holdings). Manual refs name a price source instead and never come through here.
export function platformOf(tokenRef: string, connectorId: string): string {
  const parsed = parseTokenRef(tokenRef);
  if (parsed.kind === "unknown") return connectorId;
  return parsed.namer;
}
