// Hierarchical keys: the prefix is the invalidation unit, so new queries in a domain are covered
// automatically (a missed flat key is a silent stale-data bug).
// Kept apart from queryOptions on purpose: those import server fns whose chain includes server-only
// modules, so this pure module is what lets tests verify the refresh map against real keys.
export const syncKeys = {
  all: ["sync"] as const,
  /**
   * Under `all`, so every targeted refresh covers it except the round-advance one, which reads it.
   */
  round: (portfolioId: string) => [...syncKeys.all, "round", portfolioId] as const,
};

// In the key because a pinned overview is different data; otherwise tabs would share a cache entry.
export interface PinScopeKey {
  kind: "connector" | "tag" | "account";
  connectorId?: string;
  tagId?: string;
  accountId?: string;
}

export const portfolioKeys = {
  all: ["portfolio"] as const,
  list: () => [...portfolioKeys.all, "list"] as const,
  deletePlan: (portfolioId: string) => [...portfolioKeys.all, "delete-plan", portfolioId] as const,
  tabs: () => [...portfolioKeys.all, "tabs"] as const,
  /** Separate from the overview so a pin change refreshes only this. */
  tabPins: (portfolioId: string) => [...portfolioKeys.tabs(), "pins", portfolioId] as const,
  /** QueryBoundary resetKey, not a react-query cache key: each atom has its own key. */
  overviewCompose: (portfolioId: string, pin?: PinScopeKey) =>
    [...portfolioKeys.all, "overview-compose", portfolioId, pin ?? null] as const,
  /** Not affected by pins: custom tabs narrow the list, never the curve. */
  history: (portfolioId: string, range: string) =>
    [...portfolioKeys.all, "history", portfolioId, range] as const,
  snapshotsPrefix: () => [...portfolioKeys.all, "snapshots"] as const,
  /** The key uses the hour-floored anchor; the request body's `at` is the real upper bound. */
  snapshots: (portfolioId: string, at: number, after?: number) =>
    [...portfolioKeys.all, "snapshots", portfolioId, at, after ?? null] as const,
  fiatRefs: (portfolioId: string) => [...portfolioKeys.all, "fiat-refs", portfolioId] as const,
  /** Refreshed after manual token changes. */
  fiatRefsPrefix: () => [...portfolioKeys.all, "fiat-refs"] as const,
  /** Chain ids are computed client-side from the snapshot data. */
  platformMeta: (chainIds: readonly string[]) =>
    [...portfolioKeys.all, "platform-meta", ...chainIds] as const,
};

export const accountKeys = {
  all: ["accounts"] as const,
  /** portfolioId is in the key: results are filtered per portfolio server-side. */
  list: (portfolioId: string) => [...accountKeys.all, "list", portfolioId] as const,
  /**
   * The range tier, not the computed `since`: that changes every render and would make a new cache
   * entry each frame.
   */
  history: (accountId: string, range: string) =>
    [...accountKeys.all, "history", accountId, range] as const,
  /** Range tier in the key, as above; scoped server-side, so the portfolio is in it too. */
  holdingHistory: (portfolioId: string, holdingKey: string, range: string) =>
    [...accountKeys.all, "token-value-history", portfolioId, holdingKey, range] as const,
  manualDetail: (accountId: string) => [...accountKeys.all, "manual-detail", accountId] as const,
};

export const tagKeys = {
  all: ["tags"] as const,
  list: (portfolioId: string) => [...tagKeys.all, "list", portfolioId] as const,
  accountLinks: (portfolioId: string) => [...tagKeys.all, "account-links", portfolioId] as const,
};

export const settingsKeys = {
  all: ["settings"] as const,
  providerKeys: () => [...settingsKeys.all, "provider-keys"] as const,
  valuation: () => [...settingsKeys.all, "valuation"] as const,
  dataStats: () => [...settingsKeys.all, "data-stats"] as const,
};

/** Not portfolio data: the assistant's tables sit outside the data version, so none of it is refreshed by "data.changed". */
export const assistantKeys = {
  all: ["assistant"] as const,
  status: () => [...assistantKeys.all, "status"] as const,
  settings: () => [...assistantKeys.all, "settings"] as const,
  modelKeys: () => [...assistantKeys.all, "model-keys"] as const,
  models: () => [...assistantKeys.all, "models"] as const,
  conversation: () => [...assistantKeys.all, "conversation"] as const,
  timeline: () => [...assistantKeys.all, "timeline"] as const,
  /** Memories, goals and profile; a search or filter is a child of it. */
  memory: () => [...assistantKeys.all, "memory"] as const,
  memoryView: (filter: { query: string; source: string; durability: string }) =>
    [...assistantKeys.memory(), filter] as const,
  /** Under memory: whatever refreshes what it keeps refreshes its skills too. */
  skills: () => [...assistantKeys.memory(), "skills"] as const,
  skillVersions: (id: string) => [...assistantKeys.skills(), id] as const,
  /** Under memory, as skills are: the numbers it keeps over time. */
  series: () => [...assistantKeys.memory(), "series"] as const,
  seriesPoints: (name: string) => [...assistantKeys.series(), name] as const,
  /** Under memory, as series are: the text files it keeps. */
  files: () => [...assistantKeys.memory(), "files"] as const,
  file: (path: string) => [...assistantKeys.files(), path] as const,
  /** Pending wake-ups and what each past run sent. */
  tasks: () => [...assistantKeys.all, "tasks"] as const,
  /** The lines it pinned on the overview and beside holdings. */
  pins: () => [...assistantKeys.all, "pins"] as const,
  /** Where it reaches its owner outside the app, and how each last send went. */
  channels: () => [...assistantKeys.all, "channels"] as const,
  /** Remote MCP servers its owner connected, with the tools each one offers. */
  mcpServers: () => [...assistantKeys.all, "mcp-servers"] as const,
};

export const preferenceKeys = {
  /** UI language lives in localStorage, not here. */
  all: ["preferences"] as const,
  currency: (code: string) => [...preferenceKeys.all, "currency", code] as const,
};

export const connectorKeys = {
  /** Static within a deployment, so absent from the refresh map. */
  all: ["connectors"] as const,
  catalogue: () => [...connectorKeys.all, "catalogue"] as const,
  credentialSpecs: () => [...connectorKeys.all, "credential-specs"] as const,
};

export const tokenKeys = {
  all: ["tokens"] as const,
  catalogue: () => [...tokenKeys.all, "catalogue"] as const,
  /** Names are localized, so the locale is part of the key. */
  fiatOptions: (locale: string) => [...tokenKeys.all, "fiat-options", locale] as const,
  search: (query: string) => [...tokenKeys.all, "search", query] as const,
  enrichment: () => [...tokenKeys.all, "enrichment"] as const,
};

export const dataVersionKeys = {
  /**
   * Outside every data prefix: if it were in the batch "data.changed" invalidates, it would mark
   * the version it just fetched stale and ask again.
   */
  all: ["data-version"] as const,
};
