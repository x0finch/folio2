import { Badge, Button, Input, MorphingModal, Skeleton, toast } from "@folio/ui";
import { Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { IconButton } from "@/components/icon-button";
import { useRelativeSyncedAt } from "@/lib/hooks/use-relative-synced-at";
import { type ChannelItem, channelsQuery } from "@/lib/queries/assistant";
import { assistantKeys } from "@/lib/queries/keys";
import { invalidateFor } from "@/lib/queries/refresh";
import {
  checkTelegramLink,
  confirmEmail,
  connectEmail,
  connectTelegram,
  connectWebhook,
  disconnectChannel,
  newTelegramCode,
  setDefaultChannel,
  testChannel,
} from "@/lib/server/assistant";
import { SettingsSection } from "./settings-section";

type Kind = ChannelItem["kind"];

/** How often a waiting Telegram link is checked while its code is on screen. */
const LINK_POLL_MS = 3_000;
const TOKEN_MIN_CHARS = 40;
const SECRET_MIN_CHARS = 8;
const WEBHOOK_BODY = "{text, sent_at}";

type Dialog =
  | { readonly kind: "telegram-token" }
  | { readonly kind: "telegram-link"; readonly bot: string; readonly code: string }
  | { readonly kind: "email-code"; readonly address: string }
  | { readonly kind: "webhook" }
  | { readonly kind: "disconnect"; readonly channel: Kind };

/** The owner's channels: connect, test, choose the default, disconnect. */
export function ChannelsCard() {
  const t = useTranslations("Settings.channels");
  const queryClient = useQueryClient();
  const view = useQuery(channelsQuery()).data;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const refresh = () => invalidateFor(queryClient, "assistant.channels");
  const close = () => {
    setDialog(null);
    return refresh();
  };

  const test = useMutation({
    mutationFn: (kind: Kind) => testChannel({ data: { kind, text: t("testText") } }),
    onSuccess: (result) =>
      result.ok
        ? toast.success(t("testSent"))
        : toast.error(t("testFailed", { detail: result.detail ?? "" })),
    onError: () => toast.error(t("failed")),
    onSettled: refresh,
  });
  const makeDefault = useMutation({
    mutationFn: (kind: Kind) => setDefaultChannel({ data: { kind } }),
    onError: () => toast.error(t("failed")),
    onSettled: refresh,
  });
  const startEmail = useMutation({
    mutationFn: () => connectEmail(),
    onSuccess: (result) =>
      result.sent
        ? setDialog({ kind: "email-code", address: result.address })
        : toast.error(t("testFailed", { detail: result.detail })),
    onError: () => toast.error(t("failed")),
    onSettled: refresh,
  });
  const renewCode = useMutation({
    mutationFn: () => newTelegramCode(),
    onSuccess: (result) =>
      setDialog({ kind: "telegram-link", bot: result.bot ?? "", code: result.code }),
    onError: () => toast.error(t("failed")),
  });

  const connect = (channel: ChannelItem) => {
    if (channel.kind === "telegram") return setDialog({ kind: "telegram-token" });
    if (channel.kind === "email") return startEmail.mutate();
    setDialog({ kind: "webhook" });
  };

  return (
    <SettingsSection title={t("title")}>
      <p className="text-muted-foreground text-sm">{t("intro")}</p>
      {view == null ? (
        <Skeleton className="h-32 w-full" />
      ) : (
        <ul className="flex flex-col gap-4">
          {view.channels.map((channel) => (
            <ChannelRow
              key={channel.kind}
              channel={channel}
              available={channel.kind !== "email" || view.emailAvailable}
              busy={test.isPending || makeDefault.isPending || startEmail.isPending}
              onConnect={() => connect(channel)}
              onTest={() => test.mutate(channel.kind)}
              onDefault={() => makeDefault.mutate(channel.kind)}
              onDisconnect={() => setDialog({ kind: "disconnect", channel: channel.kind })}
              onResume={() =>
                channel.kind === "telegram"
                  ? renewCode.mutate()
                  : setDialog({ kind: "email-code", address: channel.shown ?? "" })
              }
            />
          ))}
        </ul>
      )}
      {view && !view.inboundAvailable ? (
        <p className="text-muted-foreground text-xs">{t("noInbound")}</p>
      ) : null}
      <MorphingModal viewId={dialog ? `channel-${dialog.kind}` : null} onClose={close}>
        {dialog?.kind === "telegram-token" ? (
          <TelegramTokenForm
            onCancel={close}
            onSaved={(bot, code) => setDialog({ kind: "telegram-link", bot, code })}
          />
        ) : dialog?.kind === "telegram-link" ? (
          <TelegramLink bot={dialog.bot} code={dialog.code} onDone={close} />
        ) : dialog?.kind === "email-code" ? (
          <EmailCodeForm address={dialog.address} onCancel={close} onLinked={close} />
        ) : dialog?.kind === "webhook" ? (
          <WebhookForm onCancel={close} onSaved={close} />
        ) : dialog?.kind === "disconnect" ? (
          <DisconnectConfirm channel={dialog.channel} onDone={close} />
        ) : null}
      </MorphingModal>
    </SettingsSection>
  );
}

function ChannelRow({
  channel,
  available,
  busy,
  onConnect,
  onTest,
  onDefault,
  onDisconnect,
  onResume,
}: {
  channel: ChannelItem;
  available: boolean;
  busy: boolean;
  onConnect: () => void;
  onTest: () => void;
  onDefault: () => void;
  onDisconnect: () => void;
  onResume: () => void;
}) {
  const t = useTranslations("Settings.channels");
  const ago = useRelativeSyncedAt();
  const details = [
    channel.kind === "telegram" && channel.shown ? t("bot", { bot: channel.shown }) : null,
    channel.kind !== "telegram" ? channel.shown : null,
    channel.kind === "telegram" && channel.secretLast4
      ? t("token", { last4: channel.secretLast4 })
      : null,
    channel.kind === "webhook" && channel.secretLast4
      ? t("secret", { last4: channel.secretLast4 })
      : null,
    channel.state === "linked" && channel.kind === "telegram"
      ? channel.receives
        ? t("twoWay")
        : t("sendOnly")
      : null,
  ].filter((part): part is string => part !== null);
  const last = channel.last;
  return (
    <li className="flex flex-col gap-2 text-sm" data-channel={channel.kind}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <span className="font-medium">{t("kind", { kind: channel.kind })}</span>
          {channel.isDefault ? (
            <Badge status="info" size="sm" showIcon={false}>
              {t("isDefault")}
            </Badge>
          ) : null}
        </span>
        <span className="flex flex-wrap items-center justify-end gap-2">
          {!available ? (
            <span className="text-muted-foreground">{t("unavailable")}</span>
          ) : channel.state === "off" ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={onConnect}>
              {t("connect")}
            </Button>
          ) : (
            <>
              {channel.state === "waiting" ? (
                <Button variant="outline" size="sm" disabled={busy} onClick={onResume}>
                  {channel.kind === "telegram" ? t("newCode") : t("enterCode")}
                </Button>
              ) : (
                <>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={onTest}>
                    {t("test")}
                  </Button>
                  {channel.isDefault ? null : (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={onDefault}>
                      {t("makeDefault")}
                    </Button>
                  )}
                </>
              )}
              <IconButton
                aria-label={`${t("disconnect")} ${t("kind", { kind: channel.kind })}`}
                className="shrink-0 hover:bg-transparent hover:text-destructive"
                onClick={onDisconnect}
              >
                <Trash2 />
              </IconButton>
            </>
          )}
        </span>
      </div>
      <p className="text-muted-foreground text-xs">{[t(channel.state), ...details].join(" · ")}</p>
      {last ? (
        <p
          className={last.status === "sent" ? "text-muted-foreground text-xs" : "text-warn text-xs"}
        >
          {last.status === "sent"
            ? t("lastSent", { when: ago(last.at) })
            : t("lastFailed", { reason: last.reason ?? last.status })}
        </p>
      ) : null}
    </li>
  );
}

function FormButtons({
  cancel,
  submit,
  ready,
  onCancel,
}: {
  cancel: string;
  submit: string;
  ready: boolean;
  onCancel: () => void;
}) {
  return (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="outline" onClick={onCancel}>
        {cancel}
      </Button>
      <Button type="submit" disabled={!ready}>
        {submit}
      </Button>
    </div>
  );
}

function TelegramTokenForm({
  onCancel,
  onSaved,
}: {
  onCancel: () => void;
  onSaved: (bot: string, code: string) => void;
}) {
  const t = useTranslations("Settings.channels");
  const tc = useTranslations("Common");
  const [token, setToken] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (value: string) => connectTelegram({ data: { token: value } }),
    onMutate: () => setRefusal(null),
    onSuccess: (result) =>
      result.saved
        ? onSaved(result.bot, result.code)
        : setRefusal(t("telegramRefused", { detail: result.detail })),
    onError: () => setRefusal(t("failed")),
  });
  const ready = token.trim().length >= TOKEN_MIN_CHARS && !save.isPending;
  return (
    <form
      className="flex flex-col gap-6 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) save.mutate(token.trim());
      }}
    >
      <p className="font-semibold text-base">{t("telegramTitle")}</p>
      <p className="text-muted-foreground text-sm">{t("telegramHelp")}</p>
      <Input
        type="password"
        label={t("telegramToken")}
        autoComplete="off"
        spellCheck={false}
        value={token}
        onChange={setToken}
        error={refusal ?? undefined}
        reserveErrorLine
      />
      <FormButtons
        cancel={tc("cancel")}
        submit={save.isPending ? t("telegramChecking") : t("telegramSave")}
        ready={ready}
        onCancel={onCancel}
      />
    </form>
  );
}

function TelegramLink({ bot, code, onDone }: { bot: string; code: string; onDone: () => void }) {
  const t = useTranslations("Settings.channels");
  const tc = useTranslations("Common");
  const link = useQuery({
    queryKey: [...assistantKeys.channels(), "telegram-link", code],
    queryFn: () => checkTelegramLink(),
    refetchInterval: (query) => (query.state.data?.state === "linked" ? false : LINK_POLL_MS),
  });
  const linked = link.data?.state === "linked";
  return (
    <div className="flex flex-col gap-6 text-left" data-slot="telegram-link">
      <p className="font-semibold text-base">{t("linkTitle")}</p>
      {linked ? (
        <p className="text-sm">{t("linkDone")}</p>
      ) : (
        <>
          <p className="text-muted-foreground text-sm">{t("linkHelp", { bot })}</p>
          <p className="text-center font-mono text-lg tracking-widest" data-code>
            {code}
          </p>
          <a
            className="text-center text-sm underline underline-offset-4"
            href={`https://t.me/${bot}?start=${code}`}
            target="_blank"
            rel="noreferrer"
          >
            {t("linkOpen", { bot })}
          </a>
          <p className="text-center text-muted-foreground text-xs">{t("linkWaiting")}</p>
        </>
      )}
      <div className="flex justify-end">
        <Button variant={linked ? "primary" : "outline"} onClick={onDone}>
          {tc("close")}
        </Button>
      </div>
    </div>
  );
}

function EmailCodeForm({
  address,
  onCancel,
  onLinked,
}: {
  address: string;
  onCancel: () => void;
  onLinked: () => void;
}) {
  const t = useTranslations("Settings.channels");
  const tc = useTranslations("Common");
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const confirm = useMutation({
    mutationFn: (value: string) => confirmEmail({ data: { code: value } }),
    onMutate: () => setProblem(null),
    onSuccess: (result) => {
      if (result.linked) {
        toast.success(t("linked"));
        return onLinked();
      }
      setProblem(result.why === "expired" ? t("emailExpired") : t("emailWrongCode"));
    },
    onError: () => setProblem(t("failed")),
  });
  const ready = code.trim().length > 0 && !confirm.isPending;
  return (
    <form
      className="flex flex-col gap-6 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) confirm.mutate(code.trim());
      }}
    >
      <p className="font-semibold text-base">{t("emailTitle")}</p>
      <p className="text-muted-foreground text-sm">{t("emailSent", { address })}</p>
      <Input
        label={t("emailCode")}
        autoComplete="one-time-code"
        spellCheck={false}
        value={code}
        onChange={setCode}
        error={problem ?? undefined}
        reserveErrorLine
      />
      <p className="text-muted-foreground text-xs">{t("emailOnlyYours")}</p>
      <FormButtons
        cancel={tc("cancel")}
        submit={t("emailConfirm")}
        ready={ready}
        onCancel={onCancel}
      />
    </form>
  );
}

function WebhookForm({ onCancel, onSaved }: { onCancel: () => void; onSaved: () => void }) {
  const t = useTranslations("Settings.channels");
  const tc = useTranslations("Common");
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () =>
      connectWebhook({
        data: { url: url.trim(), ...(secret.trim() !== "" && { secret: secret.trim() }) },
      }),
    onMutate: () => setProblem(null),
    onSuccess: () => {
      toast.success(t("linked"));
      onSaved();
    },
    onError: (error) => setProblem(error instanceof Error ? error.message : t("failed")),
  });
  const secretOk = secret.trim() === "" || secret.trim().length >= SECRET_MIN_CHARS;
  const ready = url.trim() !== "" && secretOk && !save.isPending;
  return (
    <form
      className="flex flex-col gap-6 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) save.mutate();
      }}
    >
      <p className="font-semibold text-base">{t("webhookTitle")}</p>
      <p className="text-muted-foreground text-sm">{t("webhookHelp")}</p>
      <p className="text-muted-foreground text-xs">{t("webhookDetail", { json: WEBHOOK_BODY })}</p>
      <Input
        type="url"
        label={t("webhookUrl")}
        autoComplete="off"
        spellCheck={false}
        value={url}
        onChange={setUrl}
        error={problem ?? undefined}
        reserveErrorLine
      />
      <Input
        type="password"
        label={t("webhookSecret")}
        autoComplete="off"
        spellCheck={false}
        value={secret}
        onChange={setSecret}
      />
      <FormButtons
        cancel={tc("cancel")}
        submit={t("webhookSave")}
        ready={ready}
        onCancel={onCancel}
      />
    </form>
  );
}

function DisconnectConfirm({ channel, onDone }: { channel: Kind; onDone: () => void }) {
  const t = useTranslations("Settings.channels");
  const tc = useTranslations("Common");
  const remove = useMutation({
    mutationFn: () => disconnectChannel({ data: { kind: channel } }),
    onError: () => toast.error(t("failed")),
    onSettled: onDone,
  });
  const kind = t("kind", { kind: channel });
  return (
    <div className="text-left">
      <p className="font-semibold text-base">{t("disconnectTitle", { kind })}</p>
      <p className="mt-2 text-muted-foreground text-sm">{t("disconnectBody")}</p>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="outline" onClick={onDone}>
          {tc("cancel")}
        </Button>
        <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
          {t("disconnect")}
        </Button>
      </div>
    </div>
  );
}
