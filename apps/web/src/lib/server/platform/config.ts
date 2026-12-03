import { DEPLOYMENT_ENV_NAMES } from "@folio/upstreams";
import { Result, Schema } from "effect";

// The process environment, read by name. Each key has a schema and a description of a valid value,
// which is all a failure ever prints: values here are secrets or contain them.

const Text = Schema.String;

const DatabaseUrl = Schema.String.check(
  Schema.makeFilter((url: string) => /^(postgres(ql)?|pglite):\/\/.+/.test(url)),
);

const HttpUrl = Schema.String.check(
  Schema.makeFilter((url: string) => URL.canParse(url) && /^https?:$/.test(new URL(url).protocol)),
);

const AUTH_SECRET_MIN_CHARS = 32;
const SECRETS_KEY_BYTES = 32;

const Base64Key = Schema.String.check(
  Schema.makeFilter(
    (key: string) =>
      /^[A-Za-z0-9+/]+={0,2}$/.test(key) && Buffer.from(key, "base64").length === SECRETS_KEY_BYTES,
  ),
);

const intBetween = (minimum: number, maximum: number) =>
  Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum, maximum }));

const REQUIRED = {
  DATABASE_URL: {
    schema: DatabaseUrl,
    expects: "postgres://user:password@host:5432/database (pglite://<dir> outside production)",
  },
  BETTER_AUTH_SECRET: {
    schema: Text.check(Schema.isMinLength(AUTH_SECRET_MIN_CHARS)),
    expects: `at least ${AUTH_SECRET_MIN_CHARS} characters`,
  },
  BETTER_AUTH_URL: {
    schema: HttpUrl,
    expects: "the public origin, e.g. https://folio.example.com",
  },
  SECRETS_KEY: { schema: Base64Key, expects: `base64 of ${SECRETS_KEY_BYTES} random bytes` },
} as const;

const OPTIONAL = {
  DATABASE_POOL_MAX: { schema: intBetween(1, 100), expects: "an integer from 1 to 100" },
  /** `false` behind a transaction-mode pooler (PgBouncer, Supavisor), which can't keep prepared statements. */
  DATABASE_PREPARE: { schema: Schema.Literals(["true", "false"]), expects: "true or false" },
  PORT: { schema: intBetween(1, 65_535), expects: "a port number" },
  HOST: { schema: Text, expects: "an address to listen on" },
  /** Comma-separated extra origins better-auth trusts (wildcards allowed), for a deployment reached under more than one. */
  TRUSTED_ORIGINS: { schema: Text, expects: "comma-separated origins" },
  /** Header the reverse proxy sets to the client's address (e.g. x-real-ip); without it sign-in rate limits are shared by everyone. */
  CLIENT_IP_HEADER: { schema: Text, expects: "a header name, e.g. x-real-ip" },
  /** Comma-separated proxy addresses or CIDR ranges trusted when walking x-forwarded-for. */
  TRUSTED_PROXIES: { schema: Text, expects: "comma-separated addresses or CIDR ranges" },
  /** Comma-separated hostnames whose private addresses user-supplied destinations may reach. */
  OUTBOUND_ALLOW_PRIVATE_HOSTS: { schema: Text, expects: "comma-separated hostnames" },
  LOG_LEVEL: {
    schema: Schema.Literals(["trace", "debug", "info", "warning", "error", "fatal"]),
    expects: "trace | debug | info | warning | error | fatal",
  },
  LOG_PRETTY: { schema: Schema.Literals(["true", "false"]), expects: "true or false" },
  NODE_ENV: {
    schema: Schema.Literals(["production", "development", "test"]),
    expects: "production | development | test",
  },
  /** Another origin for a model provider's API: a gateway, or a fake in tests. Anthropic's is a bare origin. */
  ANTHROPIC_BASE_URL: {
    schema: HttpUrl,
    expects: "an http(s) origin, e.g. https://api.anthropic.com",
  },
  /** OpenAI's ends in its `/v1`. */
  OPENAI_BASE_URL: { schema: HttpUrl, expects: "an http(s) URL, e.g. https://api.openai.com/v1" },
  /** OpenRouter's ends in its `/api/v1`. */
  OPENROUTER_BASE_URL: {
    schema: HttpUrl,
    expects: "an http(s) URL, e.g. https://openrouter.ai/api/v1",
  },
  /**
   * A Brave Search API key, for the assistant's web search on a model whose provider has no search
   * of its own (OpenRouter).
   */
  BRAVE_SEARCH_API_KEY: { schema: Text, expects: "a Brave Search API key" },
  /** Resend's API key; with `EMAIL_FROM`, the assistant may email its owner. */
  RESEND_API_KEY: { schema: Text, expects: "a Resend API key (re_…)" },
  /** The sender of the assistant's email, on a domain verified with Resend. */
  EMAIL_FROM: {
    schema: Text.check(Schema.makeFilter((from: string) => /\S+@\S+\.\S+/.test(from))),
    expects: 'an address, e.g. "Folio <assistant@folio.example.com>"',
  },
  /**
   * The https origin chat services call back (Telegram's webhook). Absent, the owner's messages from
   * Telegram cannot arrive; the assistant still writes there.
   */
  PUBLIC_URL: {
    schema: Text.check(
      Schema.makeFilter((url: string) => URL.canParse(url) && new URL(url).protocol === "https:"),
    ),
    expects: "an https origin, e.g. https://folio.example.com",
  },
} as const;

const KEYS = { ...REQUIRED, ...OPTIONAL };

type ConfigKey = keyof typeof KEYS;

export const CONFIG_KEYS = Object.keys(KEYS) as ConfigKey[];

type RequiredKey = keyof typeof REQUIRED;
type ValueOf<K extends ConfigKey> = (typeof KEYS)[K]["schema"]["Type"];
type AppConfig = { [K in ConfigKey]: K extends RequiredKey ? ValueOf<K> : ValueOf<K> | undefined };

const isRequired = (key: ConfigKey): key is RequiredKey => key in REQUIRED;

type Read<K extends ConfigKey> =
  | { readonly ok: true; readonly value: AppConfig[K] }
  | { readonly ok: false; readonly problem: string };

// An empty value is unset: `KEY=` is how an env file leaves a key blank.
const read = <K extends ConfigKey>(key: K, env: NodeJS.ProcessEnv): Read<K> => {
  const raw = env[key]?.trim();
  const { schema, expects } = KEYS[key];
  if (!raw) {
    return isRequired(key)
      ? { ok: false, problem: `missing (${expects})` }
      : { ok: true, value: undefined as AppConfig[K] };
  }
  const decoded = Schema.decodeUnknownResult(schema as Schema.Codec<AppConfig[K], unknown>)(raw);
  return Result.isSuccess(decoded)
    ? { ok: true, value: decoded.success }
    : { ok: false, problem: `malformed (${expects})` };
};

/** Read per call: tests rewrite the environment. Throws on a value start-up validation would have refused. */
export const config = <K extends ConfigKey>(key: K): AppConfig[K] => {
  const result = read(key, process.env);
  if (!result.ok) throw new Error(`config: ${key} ${result.problem}`);
  return result.value;
};

export const PGLITE_PREFIX = "pglite://";

export const isPgliteUrl = (url: string): boolean => url.startsWith(PGLITE_PREFIX);

/** Why `url` may not be used under `nodeEnv`, or undefined: PGlite is for development and tests only. */
export const pgliteRefusal = (url: string, nodeEnv: string | undefined): string | undefined =>
  isPgliteUrl(url) && nodeEnv === "production"
    ? "pglite:// is for development and tests, not NODE_ENV=production"
    : undefined;

/** Start-up check of every key at once. Throws one error naming each bad key and what it should hold, never a value. */
export const validateConfig = (env: NodeJS.ProcessEnv = process.env): void => {
  const problems = CONFIG_KEYS.flatMap((key) => {
    const result = read(key, env);
    return result.ok ? [] : [`${key}: ${result.problem}`];
  });
  const url = read("DATABASE_URL", env);
  const refusal = url.ok ? pgliteRefusal(url.value, env.NODE_ENV) : undefined;
  if (refusal) problems.push(`DATABASE_URL: ${refusal}`);
  if (problems.length > 0) {
    throw new Error(`Invalid configuration:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  }
};

/**
 * The environment names upstreams declare (`defineUpstream` keys and base overrides), and nothing
 * else: their values are free-form, so an upstream checks its own at `connect`.
 */
export const upstreamKeys = (): Readonly<Record<string, string | undefined>> =>
  Object.fromEntries(DEPLOYMENT_ENV_NAMES.map((name) => [name, process.env[name]]));
