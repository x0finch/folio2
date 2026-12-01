import { upstreamKeys } from "@/lib/server/platform/config";

// Booleans only, never values. CEX accounts use per-account keys, so they're not listed.
export function handleGetProviderKeyStatus() {
  const keys = upstreamKeys();
  return {
    ZERION_API_KEY: Boolean(keys.ZERION_API_KEY),
    COINSTATS_API_KEY: Boolean(keys.COINSTATS_API_KEY),
  };
}
