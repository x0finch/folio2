// Headings of the add-account grid, in display order.
export const CONNECTOR_GROUPS = {
  manual: "Manual",
  "on-chain": "On-chain",
  exchange: "Exchange",
  "perp-dex": "Perp DEX",
} as const;

export type ConnectorGroup = keyof typeof CONNECTOR_GROUPS;
