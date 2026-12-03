import type { SendReport } from "@folio/bot";
import { FolioHttpClient, isPrivateAddress } from "@folio/upstreams";
import { Cause, Data, Duration, Effect, type Layer, Redacted } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { config } from "@/lib/server/platform/config";
import { GuardedHttpClient, isPrivateRefusal, withoutHttpTracing } from "./http";

// The requests behind each channel: Resend for email, Telegram's Bot API, and the owner's own
// webhook through the outbound guard. Each carries a secret (a provider key, a bot token in the
// path, a signing secret), so the library's spans are off and ours names only the channel.

const TELEGRAM_API = "https://api.telegram.org";
const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const SIGNATURE_HEADER = "x-folio-signature";
const SEND_TIMEOUT = Duration.seconds(15);
const REASON_MAX_CHARS = 200;
const USER_AGENT = "FolioAssistant/1.0";
const HTTP_TOO_MANY = 429;
const HTTP_SERVER_ERROR = 500;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

class PostFailure extends Data.TaggedError("PostFailure")<{
  readonly why: "timeout" | "private" | "unreachable";
}> {}

interface Posted {
  readonly status: number;
  readonly body: string;
}

type Channel = "email" | "telegram" | "webhook";

const post = (
  channel: Channel,
  url: string,
  body: string,
  headers: Readonly<Record<string, string>>,
  client: Layer.Layer<HttpClient.HttpClient>,
): Effect.Effect<Posted, PostFailure> =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const response = yield* http.execute(
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeaders({ "user-agent": USER_AGENT, ...headers }),
        HttpClientRequest.bodyText(body, "application/json"),
      ),
    );
    return { status: response.status, body: yield* response.text };
  }).pipe(
    Effect.timeout(SEND_TIMEOUT),
    Effect.mapError(
      (error) =>
        new PostFailure({
          why: Cause.isTimeoutError(error)
            ? "timeout"
            : isPrivateRefusal(error)
              ? "private"
              : "unreachable",
        }),
    ),
    withoutHttpTracing,
    Effect.provide(client),
    Effect.withSpan("assistant.channel.request", {
      kind: "client",
      attributes: { "folio.channel": channel },
    }),
  );

const cut = (text: string): string =>
  text.length > REASON_MAX_CHARS ? `${text.slice(0, REASON_MAX_CHARS)}…` : text;

const ok = (status: number) => status >= HTTP_OK_MIN && status <= HTTP_OK_MAX;

/** The provider's own words for a refusal, when its body has them. */
const describe = (body: string): string | undefined => {
  try {
    const parsed = JSON.parse(body) as { description?: unknown; message?: unknown };
    const words = parsed.description ?? parsed.message;
    return typeof words === "string" ? cut(words) : undefined;
  } catch {
    return undefined;
  }
};

const DELIVERED: SendReport = { result: "delivered", reason: "delivered" };

/** How a request went, in terms the kernel acts on: a refusal is final, a busy service is retried. */
const reportOf = (channel: string, outcome: Posted | PostFailure): SendReport => {
  if (outcome instanceof PostFailure) {
    if (outcome.why === "timeout")
      // It may have arrived: never sent again.
      return { result: "unknown", reason: `${channel} did not answer in time` };
    if (outcome.why === "private")
      return {
        result: "fatal",
        reason: `${channel}: the address is on a private network, which is refused`,
      };
    return { result: "retryable", reason: `${channel} could not be reached` };
  }
  if (ok(outcome.status)) return DELIVERED;
  const said = describe(outcome.body);
  const reason = `${channel} refused (HTTP ${outcome.status})${said ? `: ${said}` : ""}`;
  return outcome.status === HTTP_TOO_MANY || outcome.status >= HTTP_SERVER_ERROR
    ? { result: "retryable", reason }
    : { result: "fatal", reason };
};

const settled = (channel: string, request: Effect.Effect<Posted, PostFailure>) =>
  Effect.map(Effect.result(request), (result) =>
    reportOf(channel, result._tag === "Success" ? result.success : result.failure),
  );

// --- Email ---------------------------------------------------------------------------------------

/** Whether the deployment can send email at all. */
export const emailConfigured = (): boolean =>
  config("RESEND_API_KEY") !== undefined && config("EMAIL_FROM") !== undefined;

export interface Email {
  /** Resend keeps one email per key for a day, so a retried send is never a second email. */
  readonly idempotencyKey: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export const sendEmail = (email: Email): Effect.Effect<SendReport> => {
  const apiKey = config("RESEND_API_KEY");
  const from = config("EMAIL_FROM");
  if (apiKey === undefined || from === undefined)
    return Effect.succeed({ result: "fatal", reason: "email is not set up on this server" });
  return settled(
    "email",
    post(
      "email",
      RESEND_EMAILS_URL,
      JSON.stringify({
        from,
        to: [email.to],
        subject: email.subject,
        text: email.text,
        html: email.html,
      }),
      { authorization: `Bearer ${apiKey}`, "idempotency-key": email.idempotencyKey },
      FolioHttpClient,
    ),
  );
};

// --- Telegram ------------------------------------------------------------------------------------

const telegram = (token: Redacted.Redacted<string>, method: string, payload: unknown) =>
  post(
    "telegram",
    `${TELEGRAM_API}/bot${Redacted.value(token)}/${method}`,
    JSON.stringify(payload),
    {},
    FolioHttpClient,
  );

/** The bot behind a token, or why the token does not work. */
export const telegramBot = (
  token: Redacted.Redacted<string>,
): Effect.Effect<
  { readonly ok: true; readonly username: string } | { readonly ok: false; readonly detail: string }
> =>
  Effect.map(Effect.result(telegram(token, "getMe", {})), (result) => {
    if (result._tag === "Failure")
      return { ok: false, detail: reportOf("telegram", result.failure).reason };
    const posted = result.success;
    if (!ok(posted.status)) return { ok: false, detail: reportOf("telegram", posted).reason };
    try {
      const body = JSON.parse(posted.body) as { result?: { username?: unknown } };
      const username = body.result?.username;
      return typeof username === "string"
        ? { ok: true, username }
        : { ok: false, detail: "telegram answered without a bot" };
    } catch {
      return { ok: false, detail: "telegram answered without a bot" };
    }
  });

/** Points Telegram at `url` for this bot's updates, each carrying `secret` in a header. */
export const setTelegramWebhook = (
  token: Redacted.Redacted<string>,
  url: string,
  secret: string,
): Effect.Effect<SendReport> =>
  settled(
    "telegram",
    telegram(token, "setWebhook", {
      url,
      secret_token: secret,
      allowed_updates: ["message"],
      drop_pending_updates: true,
    }),
  );

export const deleteTelegramWebhook = (
  token: Redacted.Redacted<string>,
): Effect.Effect<SendReport> =>
  settled("telegram", telegram(token, "deleteWebhook", { drop_pending_updates: true }));

/** Each piece in turn; once one has arrived, a later failure may not be retried as a whole. */
export const sendTelegram = (
  token: Redacted.Redacted<string>,
  chatId: string,
  pieces: ReadonlyArray<string>,
): Effect.Effect<SendReport> =>
  Effect.gen(function* () {
    for (const [index, text] of pieces.entries()) {
      const report = yield* settled(
        "telegram",
        telegram(token, "sendMessage", { chat_id: chatId, text }),
      );
      if (report.result === "delivered") continue;
      return index === 0 ? report : { result: "unknown", reason: report.reason };
    }
    return DELIVERED;
  });

/**
 * The updates waiting for a bot with no webhook, from `offset` on; asking with an offset confirms
 * every earlier one, so it is never read again. Empty when Telegram cannot be asked.
 */
export const telegramUpdates = (
  token: Redacted.Redacted<string>,
  offset?: number,
): Effect.Effect<ReadonlyArray<unknown>> =>
  telegram(token, "getUpdates", {
    allowed_updates: ["message"],
    timeout: 0,
    ...(offset !== undefined && { offset }),
  }).pipe(
    Effect.map((posted) => {
      if (!ok(posted.status)) return [];
      try {
        const body = JSON.parse(posted.body) as { result?: unknown };
        return Array.isArray(body.result) ? body.result : [];
      } catch {
        return [];
      }
    }),
    Effect.catch(() => Effect.succeed([])),
  );

// --- Webhook -------------------------------------------------------------------------------------

/** Why a URL is not one to post to; undefined when it is. A literal private address is refused at once. */
export const webhookUrlProblem = (raw: string): string | undefined => {
  const url = URL.parse(raw.trim());
  if (url === null) return "not a URL";
  if (url.protocol !== "https:" && url.protocol !== "http:") return "only http(s) URLs";
  if (url.username !== "" || url.password !== "") return "a URL with a user name or password";
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allowed = (config("OUTBOUND_ALLOW_PRIVATE_HOSTS") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .includes(host);
  const literal = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
  if (
    !allowed &&
    (host === "localhost" || host.endsWith(".localhost") || (literal && isPrivateAddress(host)))
  )
    return "an address on a private network";
  return undefined;
};

const hmacHex = async (secret: string, body: string): Promise<string> => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** `{text, sent_at}`, signed with the owner's secret when they set one. */
export const sendWebhook = (
  url: string,
  secret: Redacted.Redacted<string> | undefined,
  text: string,
  sentAt: number,
): Effect.Effect<SendReport> =>
  Effect.gen(function* () {
    const problem = webhookUrlProblem(url);
    if (problem !== undefined)
      return { result: "fatal", reason: `webhook: ${problem}, which is refused` } as const;
    const body = JSON.stringify({ text, sent_at: new Date(sentAt).toISOString() });
    const signature =
      secret === undefined
        ? undefined
        : yield* Effect.promise(() => hmacHex(Redacted.value(secret), body));
    return yield* settled(
      "webhook",
      post(
        "webhook",
        url,
        body,
        signature === undefined ? {} : { [SIGNATURE_HEADER]: `sha256=${signature}` },
        GuardedHttpClient,
      ),
    );
  });
