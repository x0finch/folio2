// Every account kind, named here so stored rows and the client can type them without the registry.
// `@folio/connectors` defines exactly these (its registry test checks both directions).
export type ConnectorId =
  | "evm"
  | "bitcoin"
  | "solana"
  | "sui"
  | "cosmos"
  | "binance"
  | "okx"
  | "bybit"
  | "hyperliquid"
  | "manual"
  | "custom";
