import { REQUIRED_DEPLOYMENT_KEYS } from "@folio/upstreams";
import { upstreamKeys } from "@/lib/server/platform/config";

interface ProviderKeyStatus {
  readonly key: string;
  readonly label: string;
  readonly configured: boolean;
}

// Booleans only, never values.
export function handleGetProviderKeyStatus(): ProviderKeyStatus[] {
  const keys = upstreamKeys();
  return REQUIRED_DEPLOYMENT_KEYS.map(({ key, label }) => ({
    key,
    label,
    configured: Boolean(keys[key]),
  }));
}
