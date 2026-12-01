import { guardedFetch as guardFor } from "@folio/upstreams";
import { config } from "./config";

/**
 * `fetch` for a destination the app did not choose (a logo URL an upstream or a user's source handed over):
 * private, loopback and link-local addresses are refused at connect time, on every redirect hop,
 * except for hosts in `OUTBOUND_ALLOW_PRIVATE_HOSTS`.
 */
export const guardedFetch: typeof globalThis.fetch = (input, init) =>
  guardFor(config("OUTBOUND_ALLOW_PRIVATE_HOSTS"))(input, init);
