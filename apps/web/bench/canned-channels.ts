// The places the assistant reaches its owner, answered by the bench: the owner's Telegram bot, the
// email provider, and the owner's own webhook. Each answers as the real one does and keeps what it
// was sent, so `state` shows what reached the owner and where.

const TELEGRAM_HOST = "api.telegram.org";
const RESEND_HOST = "api.resend.com";
export const BENCH_WEBHOOK_HOST = "hooks.bench.invalid";
/** The bench owner's own Telegram chat. */
export const BENCH_OWNER_CHAT = 7_001;
const BENCH_TELEGRAM_BOT = "bench_folio_bot";
/** A token in BotFather's shape; only the canned Telegram ever sees it. */
export const BENCH_TELEGRAM_TOKEN = "7000000001:AAbenchOnlyTokenNeverSentAnywhere0";

export interface Delivered {
  readonly at: number;
  readonly channel: "telegram" | "email" | "webhook";
  readonly to: string;
  readonly text: string;
  /** The subject of an email; the signature header of a webhook. */
  readonly detail?: string | undefined;
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const botUser = {
  id: 7_000_000_001,
  is_bot: true,
  first_name: "Bench",
  username: BENCH_TELEGRAM_BOT,
};

export const makeCannedChannels = (now: () => number) => {
  const delivered: Array<Delivered> = [];
  /** Where Telegram was told to post updates, and the secret it sends with each. */
  let hook: { readonly url: string; readonly secret: string } | undefined;
  let messageId = 0;

  const telegram = (method: string, body: Record<string, unknown>): Response => {
    switch (method) {
      case "getMe":
        return json({ ok: true, result: { ...botUser, can_join_groups: true } });
      case "setWebhook":
        hook = { url: String(body.url), secret: String(body.secret_token) };
        return json({ ok: true, result: true, description: "Webhook was set" });
      case "deleteWebhook":
        hook = undefined;
        return json({ ok: true, result: true, description: "Webhook was deleted" });
      case "getUpdates":
        return json({ ok: true, result: [] });
      case "sendMessage": {
        const chat = String(body.chat_id);
        if (chat !== String(BENCH_OWNER_CHAT))
          return json(
            { ok: false, error_code: 400, description: "Bad Request: chat not found" },
            400,
          );
        delivered.push({ at: now(), channel: "telegram", to: chat, text: String(body.text) });
        return json({
          ok: true,
          result: {
            message_id: ++messageId,
            from: botUser,
            chat: { id: BENCH_OWNER_CHAT, first_name: "Owner", type: "private" },
            date: Math.floor(now() / 1_000),
            text: body.text,
          },
        });
      }
      default:
        return json({ ok: false, error_code: 404, description: "Not Found" }, 404);
    }
  };

  /** The canned answer for this request, or undefined when no channel lives at its host. */
  const answer = async (url: URL, request: Request): Promise<Response | undefined> => {
    if (url.hostname === TELEGRAM_HOST) {
      const raw = await request.text();
      return telegram(url.pathname.split("/").at(-1) ?? "", raw === "" ? {} : JSON.parse(raw));
    }
    if (url.hostname === RESEND_HOST && url.pathname === "/emails") {
      const body = JSON.parse(await request.text()) as {
        to: ReadonlyArray<string>;
        subject: string;
        text: string;
      };
      delivered.push({
        at: now(),
        channel: "email",
        to: body.to.join(", "),
        text: body.text,
        detail: body.subject,
      });
      return json({ id: `bench-email-${delivered.length}` });
    }
    if (url.hostname === BENCH_WEBHOOK_HOST) {
      const body = JSON.parse(await request.text()) as { text: string };
      delivered.push({
        at: now(),
        channel: "webhook",
        to: url.href,
        text: body.text,
        detail: request.headers.get("x-folio-signature") ?? undefined,
      });
      return new Response(null, { status: 204 });
    }
    return undefined;
  };

  return {
    answer,
    delivered: (): ReadonlyArray<Delivered> => delivered,
    hook: () => hook,
    /** The code the last email carried, as the owner would read it there. */
    lastEmailCode: (): string | undefined =>
      /: ([A-Z2-9]{8})\b/.exec(delivered.findLast((d) => d.channel === "email")?.text ?? "")?.[1],
  };
};
