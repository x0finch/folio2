import { env } from "cloudflare:workers";

/** Every deployment value the app reads by its own name; the single list of them. */
interface AppConfig {
  readonly BETTER_AUTH_SECRET: string;
  readonly BETTER_AUTH_URL: string;
  readonly SECRETS_KEY: string;
  /** Preview env only: comma-separated extra trusted origins (wildcards allowed). */
  readonly PREVIEW_TRUSTED_ORIGINS?: string;
  readonly LOG_LEVEL?: string;
  readonly LOG_PRETTY?: string;
}

/** Read per call, never cached: values can differ per deployment and tests rewrite them. */
export const config = <K extends keyof AppConfig>(key: K): AppConfig[K] =>
  (env as unknown as AppConfig)[key];

/**
 * Deployment keys whose names are declared elsewhere: by upstreams (`defineUpstream` `keys`) and
 * connector providers (`creds`). Callers look up only the names those declare.
 */
export const upstreamKeys = (): Readonly<Record<string, string | undefined>> =>
  env as unknown as Readonly<Record<string, string | undefined>>;
