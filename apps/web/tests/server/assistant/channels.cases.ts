import { createHmac } from "node:crypto";
import { SEND_TO_CHANNEL } from "@folio/bot/capabilities";
import {
  callTool,
  makeScriptedBrain,
  type Script,
  say,
  scriptedBrainLayer,
} from "@folio/bot/testing";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleConfirmEmail,
  handleConnectEmail,
  handleConnectTelegram,
  handleConnectWebhook,
  handleDisconnectChannel,
  handleGetChannels,
  handleSetDefaultChannel,
  handleTestChannel,
  TELEGRAM_SECRET_HEADER,
} from "@/lib/server/assistant/channels";
import { handleResetAssistant } from "@/lib/server/assistant/control";
import { handleGetConversation, handleSendMessage } from "@/lib/server/assistant/conversation";
import { makeAssistantHost } from "@/lib/server/assistant/host";
import { handleSaveModelKey } from "@/lib/server/assistant/keys";
import { handleSetDefaultModel } from "@/lib/server/assistant/models";
import { handleSetTimeZone } from "@/lib/server/assistant/settings";
import { handleGetTasks } from "@/lib/server/assistant/tasks";
import { assistantHost, attachAssistant } from "@/lib/server/platform/assistant";
import { Route as ExportRoute } from "@/routes/api/assistant-export";
import { Route as TelegramRoute } from "@/routes/api/assistant-telegram/$hook";
import { sql } from "../_kit/database";
import { json } from "../_kit/outbound";
import { call, callExit } from "../_kit/run";
import { appRequest, type SignedIn, signUp } from "../_kit/session";

describe("assistant/channels", () => {
  // Places outside the app where the assistant reaches its owner, through the production host,
  // handlers, store and webhook route; only the model, the clock-free chat services and the owner's
  // own endpoint are fakes, answering as the real ones do.

  const TOKEN = "7712345678:AAHk3s9Qx-TestOnlyTokenForChannelsZ9k1";
  const PUBLIC_URL = "https://folio.example.test";
  const WEBHOOK_SECRET = "s3cret-signing-value";
  const OWNER_CHAT = 4242;
  const STRANGER_CHAT = 9999;

  const scripted = makeScriptedBrain();
  const tick = () => Effect.runPromise(assistantHost().tick);

  interface Sent {
    readonly url: URL;
    readonly headers: Headers;
    readonly body: string;
  }
  let sent: Array<Sent>;
  /** What a chat service or endpoint answers instead of the real one; undefined means unreachable. */
  let answer: (request: Sent) => Response | undefined;

  const telegramUser = { id: OWNER_CHAT, is_bot: false, first_name: "Owner" };
  const telegramBotUser = {
    id: 7712345678,
    is_bot: true,
    first_name: "Owner Folio",
    username: "owner_folio_bot",
  };
  const telegram = (request: Sent): Response | undefined => {
    const method = request.url.pathname.split("/").at(-1);
    if (method === "getMe")
      return json({
        ok: true,
        result: {
          ...telegramBotUser,
          can_join_groups: true,
          can_read_all_group_messages: false,
          supports_inline_queries: false,
        },
      });
    if (method === "setWebhook")
      return json({ ok: true, result: true, description: "Webhook was set" });
    if (method === "deleteWebhook")
      return json({ ok: true, result: true, description: "Webhook was deleted" });
    if (method === "sendMessage") {
      const body = JSON.parse(request.body) as { chat_id: string; text: string };
      return json({
        ok: true,
        result: {
          message_id: sent.length,
          from: telegramBotUser,
          chat: { id: Number(body.chat_id), first_name: "Owner", type: "private" },
          date: 1_780_000_000,
          text: body.text,
        },
      });
    }
    return undefined;
  };

  const routes = (request: Sent): Response | undefined => {
    if (request.url.hostname === "api.anthropic.com")
      return json({
        data: [{ id: "claude-test", display_name: "Claude Test", created_at: "2026-01-01" }],
        has_more: false,
      });
    if (request.url.hostname === "api.telegram.org") return telegram(request);
    if (request.url.hostname === "api.resend.com")
      return json({ id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
    return answer(request);
  };

  const sentTo = (host: string, method?: string) =>
    sent.filter(
      (request) =>
        request.url.hostname === host &&
        (method === undefined || request.url.pathname.endsWith(`/${method}`)),
    );

  let owner: SignedIn;
  beforeEach(async () => {
    await sql("DELETE FROM model_keys");
    await sql("DELETE FROM assistant_settings");
    owner = await signUp("channels-owner@example.test");
    attachAssistant(makeAssistantHost(scriptedBrainLayer(scripted)));
    sent = [];
    answer = () => undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const recorded = {
        url: new URL(request.url),
        headers: request.headers,
        body: await request.text(),
      };
      sent.push(recorded);
      const response = routes(recorded);
      if (response === undefined) throw new TypeError("fetch failed");
      return response;
    });
    process.env.PUBLIC_URL = PUBLIC_URL;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PUBLIC_URL;
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
  });

  const middayZone = (): string => {
    const offset = 12 - new Date().getUTCHours();
    if (offset === 0) return "Etc/GMT";
    return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
  };

  /** A running assistant, introduced, at midday in its owner's zone. */
  const introduced = async () => {
    await call(owner.userId, handleSaveModelKey({ provider: "anthropic", key: "sk-ant-api03-k" }));
    await call(owner.userId, handleSetDefaultModel({ ref: "anthropic:claude-test" }));
    await call(owner.userId, handleSetTimeZone({ timeZone: middayZone() }));
    scripted.script(say("Hi."));
    await tick();
  };

  const using =
    (calls: ReadonlyArray<readonly [string, unknown]>, text = ""): Script =>
    (input) =>
      Effect.gen(function* () {
        for (const [name, args] of calls) yield* callTool(input, name, args);
        return { text, usage: { inputTokens: 0, outputTokens: 0 }, summary: "Did it." };
      });

  type Handler = (ctx: { request: Request; params?: unknown }) => Promise<Response>;
  const route = (file: unknown, method: string): Handler =>
    (file as { options: { server: { handlers: Record<string, Handler> } } }).options.server
      .handlers[method] as Handler;

  const update = (hookId: string, secret: string, body: unknown) =>
    route(
      TelegramRoute,
      "POST",
    )({
      params: { hook: hookId },
      request: appRequest(`/api/assistant-telegram/${hookId}`, {
        method: "POST",
        headers: { [TELEGRAM_SECRET_HEADER]: secret, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    });

  const fromChat = (updateId: number, chat: number, text: string) => ({
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { ...telegramUser, id: chat },
      chat: { id: chat, first_name: "Owner", type: "private" },
      date: 1_780_000_000,
      text,
    },
  });

  const channel = async (kind: string) =>
    (await call(owner.userId, handleGetChannels())).channels.find((c) => c.kind === kind);

  /** Saves the token and links the owner's chat; hands back the hook and its secret. */
  const linkTelegram = async () => {
    const saved = await call(owner.userId, handleConnectTelegram({ token: TOKEN }));
    if (!saved.saved) throw new Error(saved.detail);
    const registered = JSON.parse(sentTo("api.telegram.org", "setWebhook").at(-1)?.body ?? "{}");
    const hookId = String(registered.url).split("/").at(-1) ?? "";
    const secret = String(registered.secret_token);
    expect(
      (await update(hookId, secret, fromChat(1, OWNER_CHAT, `/start ${saved.code}`))).status,
    ).toBe(200);
    return { hookId, secret, code: saved.code };
  };

  describe("telegram", () => {
    it("telegram: a token is sealed, the webhook registered, and the first chat with the code is linked", async () => {
      const saved = await call(owner.userId, handleConnectTelegram({ token: TOKEN }));
      expect(saved).toMatchObject({ saved: true, bot: "owner_folio_bot", inbound: true });
      if (!saved.saved) return;
      expect(saved.code).toMatch(/^[A-Z2-9]{8}$/);

      const registered = JSON.parse(sentTo("api.telegram.org", "setWebhook")[0]?.body ?? "{}");
      expect(registered.url).toMatch(
        /^https:\/\/folio\.example\.test\/api\/assistant-telegram\/[0-9a-f-]{36}$/,
      );
      expect(registered.secret_token).toMatch(/^[0-9a-f]{64}$/);
      expect(registered.allowed_updates).toEqual(["message"]);
      const hookId = String(registered.url).split("/").at(-1) ?? "";

      const [row] = await sql(
        "SELECT sealed_secret, secret_last4, link_code_hash, hook_secret_hash FROM assistant_channels WHERE user_id = ?",
        owner.userId,
      );
      expect(JSON.stringify(row)).not.toContain(TOKEN);
      expect(JSON.stringify(row)).not.toContain(saved.code);
      expect(JSON.stringify(row)).not.toContain(registered.secret_token);
      expect(row?.secret_last4).toBe("Z9k1");

      const waiting = await call(owner.userId, handleGetChannels());
      expect(waiting.channels.find((c) => c.kind === "telegram")).toMatchObject({
        state: "waiting",
        shown: "owner_folio_bot",
        secretLast4: "Z9k1",
      });
      expect(JSON.stringify(waiting)).not.toContain(TOKEN);
      expect(JSON.stringify(waiting)).not.toContain(saved.code);

      // A wrong secret is refused; a stranger's chat, even with words, links nothing.
      expect((await update(hookId, "wrong", fromChat(1, OWNER_CHAT, saved.code))).status).toBe(401);
      expect(
        (await update(hookId, registered.secret_token, fromChat(2, STRANGER_CHAT, "hello"))).status,
      ).toBe(200);
      expect((await channel("telegram"))?.state).toBe("waiting");

      expect(
        (
          await update(
            hookId,
            registered.secret_token,
            fromChat(3, OWNER_CHAT, `/start ${saved.code}`),
          )
        ).status,
      ).toBe(200);
      expect(await channel("telegram")).toMatchObject({
        state: "linked",
        isDefault: true,
        receives: true,
      });
      const confirmation = JSON.parse(sentTo("api.telegram.org", "sendMessage")[0]?.body ?? "{}");
      expect(confirmation.chat_id).toBe(String(OWNER_CHAT));

      // The code is spent: a stranger sending it later is not heard.
      expect(
        (await update(hookId, registered.secret_token, fromChat(4, STRANGER_CHAT, saved.code)))
          .status,
      ).toBe(200);
      expect(
        await sql("SELECT target FROM assistant_channels WHERE user_id = ?", owner.userId),
      ).toEqual([{ target: String(OWNER_CHAT) }]);
    });

    it("telegram: the linked chat writes and is answered there; a repeat or a wrong secret does nothing", async () => {
      await introduced();
      const { hookId, secret } = await linkTelegram();
      const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
      const asked = fromChat(7, OWNER_CHAT, `how am I doing? my key is ${key}`);
      expect((await update(hookId, secret, asked)).status).toBe(200);
      expect((await update(hookId, secret, asked)).status).toBe(200);
      expect((await update(hookId, "wrong", fromChat(8, OWNER_CHAT, "again"))).status).toBe(401);
      expect((await update(hookId, secret, fromChat(9, STRANGER_CHAT, "me too"))).status).toBe(200);

      scripted.script(say("You are up 3% this week."));
      await tick();

      const letters = await sql(
        "SELECT text, source FROM assistant_events WHERE user_id = ? AND kind = 'message'",
        owner.userId,
      );
      expect(letters).toHaveLength(1);
      expect(letters[0]?.source).toBe("telegram");
      expect(String(letters[0]?.text)).not.toContain(key);
      const brainSaw = JSON.stringify(scripted.inputs.at(-1));
      expect(brainSaw).toContain("Your owner wrote this through telegram");
      expect(brainSaw).not.toContain(TOKEN);
      expect(brainSaw).not.toContain(key);

      const replies = sentTo("api.telegram.org", "sendMessage").map((request) =>
        JSON.parse(request.body),
      );
      expect(replies.at(-1)).toEqual({
        chat_id: String(OWNER_CHAT),
        text: "You are up 3% this week.",
      });
      expect(replies.filter((reply) => reply.chat_id === String(STRANGER_CHAT))).toEqual([]);

      const items = (await call(owner.userId, handleGetConversation({ limit: 50 }))).items;
      expect(
        items.flatMap((item) =>
          item.kind === "letter" || item.kind === "message" ? [[item.kind, item.channel]] : [],
        ),
      ).toEqual([
        ["message", null],
        ["letter", "telegram"],
        ["message", "telegram"],
      ]);
    });
  });

  describe("a task asked for from a channel", () => {
    it("telegram: a job set from the chat delivers there, and the Tasks screen says so", async () => {
      await introduced();
      const { hookId, secret } = await linkTelegram();
      expect(
        (await update(hookId, secret, fromChat(7, OWNER_CHAT, "weekday summary at 8 please")))
          .status,
      ).toBe(200);
      scripted.script(
        using(
          [["wake_me", { note: "weekday summary", repeat: { at: "08:00", days: ["mon"] } }]],
          "Set.",
        ),
      );
      await tick();
      const { tasks } = await call(owner.userId, handleGetTasks());
      expect(tasks.find((task) => !task.routine)).toMatchObject({ channel: "telegram" });
    });
  });

  describe("email", () => {
    it("email: offered only with a provider, verified by a code to the account address, sent only there", async () => {
      expect((await call(owner.userId, handleGetChannels())).emailAvailable).toBe(false);
      expect(Exit.isFailure(await callExit(owner.userId, handleConnectEmail()))).toBe(true);

      process.env.RESEND_API_KEY = "re_test_only_key_1234";
      process.env.EMAIL_FROM = "Folio <assistant@folio.example.test>";
      await introduced();
      const persona = () =>
        scripted.inputs.at(-1)?.picture.find((part) => part.title === "Who you are")?.body ?? "";
      expect(persona()).toContain(
        "(sending email or any message outside this app, reaching anyone but my owner, logging in to a site)",
      );
      const started = await call(owner.userId, handleConnectEmail());
      expect(started).toMatchObject({ sent: true, address: "channels-owner@example.test" });
      const codeMail = JSON.parse(sentTo("api.resend.com")[0]?.body ?? "{}");
      expect(codeMail.to).toEqual(["channels-owner@example.test"]);
      const code = /: ([A-Z2-9]{8})/.exec(codeMail.text)?.[1] ?? "";
      expect(code).not.toBe("");

      expect(await call(owner.userId, handleConfirmEmail({ code: "WRONG234" }))).toEqual({
        linked: false,
        why: "wrong-code",
      });
      expect(await call(owner.userId, handleConfirmEmail({ code: code.toLowerCase() }))).toEqual({
        linked: true,
      });
      expect(await channel("email")).toMatchObject({
        state: "linked",
        shown: "channels-owner@example.test",
        isDefault: true,
      });

      await call(owner.userId, handleSendMessage({ text: "Mail me the summary." }));
      scripted.script(
        using([[SEND_TO_CHANNEL, { text: "**Weekly**: up 3%", channel: "email" }]], "Sent."),
      );
      await tick();
      const mail = sentTo("api.resend.com").at(-1);
      expect(JSON.parse(mail?.body ?? "{}")).toMatchObject({
        from: "Folio <assistant@folio.example.test>",
        to: ["channels-owner@example.test"],
        text: "**Weekly**: up 3%",
        html: "<p><strong>Weekly</strong>: up 3%</p>",
      });
      expect(mail?.headers.get("authorization")).toBe("Bearer re_test_only_key_1234");
      expect(persona()).toContain(
        "I reach my owner, and only my owner, here and through their channels (email). When a request needs an ability I do not have (reaching anyone but my owner, logging in to a site)",
      );
      expect(mail?.headers.get("idempotency-key")).not.toBeNull();

      // The address it proved is the only one: once the account's changes, nothing goes.
      await sql(
        'UPDATE "user" SET email = ? WHERE id = ?',
        "someone-else@example.test",
        owner.userId,
      );
      const before = sentTo("api.resend.com").length;
      expect(await call(owner.userId, handleTestChannel({ kind: "email", text: "hi" }))).toEqual({
        ok: false,
        detail: "the account email changed since email was connected; connect it again",
      });
      expect(sentTo("api.resend.com")).toHaveLength(before);
    });
  });

  describe("webhook", () => {
    it("webhook: posts signed JSON; a private address is refused", async () => {
      for (const url of [
        "http://127.0.0.1:8080/hook",
        "http://localhost/x",
        "http://[::1]/x",
        "ftp://a.test/x",
      ])
        expect(Exit.isFailure(await callExit(owner.userId, handleConnectWebhook({ url })))).toBe(
          true,
        );
      expect(
        await sql("SELECT kind FROM assistant_channels WHERE user_id = ?", owner.userId),
      ).toEqual([]);

      const url = "https://hooks.example.test/in/tok3n";
      answer = (request) =>
        request.url.href === url ? new Response(null, { status: 204 }) : undefined;
      await call(owner.userId, handleConnectWebhook({ url, secret: WEBHOOK_SECRET }));
      expect(await channel("webhook")).toMatchObject({
        state: "linked",
        shown: "hooks.example.test",
        secretLast4: "alue",
      });
      expect(JSON.stringify(await call(owner.userId, handleGetChannels()))).not.toContain("tok3n");

      expect(
        await call(owner.userId, handleTestChannel({ kind: "webhook", text: "hello" })),
      ).toEqual({
        ok: true,
        detail: null,
      });
      const posted = sentTo("hooks.example.test")[0];
      const body = JSON.parse(posted?.body ?? "{}");
      expect(Object.keys(body)).toEqual(["text", "sent_at"]);
      expect(body.text).toBe("hello");
      expect(Number.isNaN(Date.parse(body.sent_at))).toBe(false);
      expect(posted?.headers.get("x-folio-signature")).toBe(
        `sha256=${createHmac("sha256", WEBHOOK_SECRET)
          .update(posted?.body ?? "")
          .digest("hex")}`,
      );

      // A destination that turned private is refused at the send too, before any request.
      await sql(
        "UPDATE assistant_channels SET target = ? WHERE user_id = ? AND kind = 'webhook'",
        "http://10.0.0.5/hook",
        owner.userId,
      );
      const before = sent.length;
      expect(await call(owner.userId, handleTestChannel({ kind: "webhook", text: "x" }))).toEqual({
        ok: false,
        detail: "webhook: an address on a private network, which is refused",
      });
      expect(sent).toHaveLength(before);
    });
  });

  describe("on the screen", () => {
    it("test, default and disconnect", async () => {
      answer = () => new Response(null, { status: 200 });
      await call(owner.userId, handleConnectWebhook({ url: "https://hooks.example.test/a" }));
      await linkTelegram();
      expect((await channel("webhook"))?.isDefault).toBe(true);
      expect((await channel("telegram"))?.isDefault).toBe(false);

      await call(owner.userId, handleSetDefaultChannel({ kind: "telegram" }));
      expect((await channel("telegram"))?.isDefault).toBe(true);
      expect((await channel("webhook"))?.isDefault).toBe(false);
      expect(
        Exit.isFailure(await callExit(owner.userId, handleSetDefaultChannel({ kind: "email" }))),
      ).toBe(true);

      expect(
        await call(owner.userId, handleTestChannel({ kind: "telegram", text: "ping" })),
      ).toEqual({
        ok: true,
        detail: null,
      });
      expect(JSON.parse(sentTo("api.telegram.org", "sendMessage").at(-1)?.body ?? "{}")).toEqual({
        chat_id: String(OWNER_CHAT),
        text: "ping",
      });

      answer = () => new Response(JSON.stringify({ message: "gone" }), { status: 410 });
      expect(
        await call(owner.userId, handleTestChannel({ kind: "webhook", text: "ping" })),
      ).toEqual({
        ok: false,
        detail: "webhook refused (HTTP 410): gone",
      });

      await call(owner.userId, handleDisconnectChannel({ kind: "telegram" }));
      expect(sentTo("api.telegram.org", "deleteWebhook")).toHaveLength(1);
      expect(await channel("telegram")).toMatchObject({ state: "off", secretLast4: null });
      expect((await channel("webhook"))?.isDefault).toBe(true);
    });
  });

  describe("reset and export", () => {
    it("reset removes channels and unregisters Telegram; export lists them without secrets", async () => {
      await introduced();
      answer = () => new Response(null, { status: 200 });
      await call(
        owner.userId,
        handleConnectWebhook({
          url: "https://hooks.example.test/in/tok3n",
          secret: WEBHOOK_SECRET,
        }),
      );
      const { secret, code } = await linkTelegram();
      const hashes = await sql(
        "SELECT sealed_secret, hook_secret_hash FROM assistant_channels WHERE user_id = ?",
        owner.userId,
      );

      const res = await route(
        ExportRoute,
        "GET",
      )({
        request: appRequest("/api/assistant-export", {}, owner),
      });
      const text = await res.text();
      const file = JSON.parse(text);
      expect(file.channels).toEqual([
        expect.objectContaining({ kind: "telegram", linked: true, label: "owner_folio_bot" }),
        expect.objectContaining({ kind: "webhook", linked: true, target: "hooks.example.test" }),
      ]);
      for (const hidden of [TOKEN, WEBHOOK_SECRET, secret, code, "tok3n"])
        expect(text).not.toContain(hidden);
      for (const row of hashes)
        for (const value of Object.values(row))
          if (value) expect(text).not.toContain(String(value));

      await call(owner.userId, handleResetAssistant({ confirm: true }));
      expect(sentTo("api.telegram.org", "deleteWebhook")).toHaveLength(1);
      expect(
        await sql("SELECT kind FROM assistant_channels WHERE user_id = ?", owner.userId),
      ).toEqual([]);
    });
  });
});
