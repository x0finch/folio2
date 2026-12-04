import { Button, MorphingModal, Skeleton, toast } from "@folio/ui";
import { RefreshCw, Trash2, X } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Suspense, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { IconButton } from "@/components/icon-button";
import { usePreferCurrency } from "@/lib/hooks/use-prefer-currency";
import { useRelativeSyncedAt } from "@/lib/hooks/use-relative-synced-at";
import {
  type AssistantStatus,
  assistantSettingsQuery,
  assistantStatusQuery,
  type ModelKey,
  modelKeysQuery,
  modelListQuery,
  refreshModelList,
  syncAssistantSettings,
} from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import {
  pauseAssistant,
  removeModelKey,
  resumeAssistant,
  saveModelKey,
  setChoreModel,
  setDefaultModel,
  setTimeZone,
} from "@/lib/server/assistant";
import { ModelPicker } from "@/routes/_authed/-assistant/model-picker";
import { MemoryPage } from "@/routes/_authed/-assistant/workspace-tabs";
import { ASSISTANT_SECTION_ID, takePendingReveal } from "./assistant-anchor";
import {
  AssistantExport,
  AssistantName,
  AssistantReset,
  AssistantRightNow,
} from "./assistant-control";
import { type KeyTarget, ModelKeyModal } from "./model-key-modal";
import { SettingRow } from "./setting-row";
import { SettingsSection } from "./settings-section";

type Provider = ModelKey["provider"];

const deviceTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

export function AssistantCard() {
  const t = useTranslations("Settings");
  const status = useQuery(assistantStatusQuery()).data;
  return (
    <div id={ASSISTANT_SECTION_ID} ref={takePendingReveal} className="scroll-mt-20">
      <SettingsSection
        title={t("assistant")}
        action={status ? <AssistantActions status={status} /> : null}
      >
        <ModelKeys />
        <DefaultModel />
        <ChoreModel />
        {status ? <AssistantName status={status} /> : null}
        {status ? <AssistantRightNow status={status} /> : null}
        <AssistantMemory />
        <Locale />
        <SettingRow label={t("tokensToday")}>
          {status ? <TokensToday status={status} /> : <Skeleton className="h-5 w-24" />}
        </SettingRow>
        <AssistantExport />
        <AssistantReset />
      </SettingsSection>
    </div>
  );
}

/** Everything it remembers, on one page the reader can change. */
function AssistantMemory() {
  const t = useTranslations("Settings");
  return (
    <div className="flex flex-col gap-3 py-3" data-slot="assistant-memory">
      <p className="text-sm">{t("assistantMemory")}</p>
      <Suspense fallback={<Skeleton className="h-16 w-full" />}>
        <MemoryPage />
      </Suspense>
    </div>
  );
}

function AssistantActions({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Settings");
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: (pause: boolean) => (pause ? pauseAssistant() : resumeAssistant()),
    onError: () => toast.error(t("assistantStateFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.state"),
  });
  const canRun = status.state === "active" || status.state === "paused";
  return (
    <div className="flex items-center gap-2">
      {canRun ? (
        <Button
          variant="outline"
          size="sm"
          disabled={toggle.isPending}
          onClick={() => toggle.mutate(status.state === "active")}
        >
          {status.state === "active" ? t("pauseAssistant") : t("resumeAssistant")}
        </Button>
      ) : null}
      <Link
        to="/{-$page}"
        params={{ page: "assistant" }}
        className="rounded-full px-3 py-2 text-sm underline-offset-4 hover:underline"
      >
        {t("openAssistant")}
      </Link>
    </div>
  );
}

function TokensToday({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Settings");
  const format = useFormatter();
  return (
    <span className="text-muted-foreground text-sm tabular-nums">
      {t("tokensOfBudget", {
        // sensitive-ok: model tokens used today, not money
        used: format.number(status.tokensToday),
        budget: format.number(status.dailyTokenBudget),
      })}
    </span>
  );
}

export function ModelKeys() {
  const t = useTranslations("Settings");
  const queryClient = useQueryClient();
  const { currency } = usePreferCurrency();
  const keys = useQuery(modelKeysQuery()).data;
  const [editing, setEditing] = useState<KeyTarget | null>(null);
  const [removing, setRemoving] = useState<KeyTarget | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async (vars: { provider: Provider; key: string }) => {
      await syncAssistantSettings(queryClient, currency.code);
      return saveModelKey({ data: vars });
    },
    onMutate: () => setRefusal(null),
    onSuccess: (result) => {
      const label = editing?.label ?? result.provider;
      if (!result.saved) {
        setRefusal(t("keyRejected", { provider: label, detail: result.detail ?? "" }));
        return;
      }
      if (!result.ok) toast.message(t("keySavedUnchecked", { provider: label }));
      setEditing(null);
      return invalidateFor(queryClient, "assistant.key");
    },
    onError: () => setRefusal(t("keySaveFailed")),
  });

  const remove = useMutation({
    mutationFn: (provider: Provider) => removeModelKey({ data: { provider } }),
    onError: () => toast.error(t("removeKeyFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.key"),
  });

  function open(target: KeyTarget) {
    setRefusal(null);
    setEditing(target);
  }

  return (
    <div className="flex flex-col">
      {keys == null ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <ul className="flex flex-col gap-2">
          {keys.map((key) => (
            <KeyRow
              key={key.provider}
              modelKey={key}
              onEdit={() => open({ provider: key.provider, label: key.label })}
              onRemove={() => setRemoving({ provider: key.provider, label: key.label })}
            />
          ))}
        </ul>
      )}
      <ModelKeyModal
        target={editing}
        saving={save.isPending}
        error={refusal}
        onClose={() => setEditing(null)}
        onSave={(key) => {
          if (editing) save.mutate({ provider: editing.provider as Provider, key });
        }}
      />
      <RemoveKeyModal
        target={removing}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) remove.mutate(removing.provider as Provider);
          setRemoving(null);
        }}
      />
    </div>
  );
}

function KeyRow({
  modelKey,
  onEdit,
  onRemove,
}: {
  modelKey: ModelKey;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations("Settings");
  const ago = useRelativeSyncedAt();
  const state = !modelKey.set
    ? { text: t("keyNotSet"), tone: "text-muted-foreground" }
    : modelKey.refusedAt !== null
      ? { text: t("keyRefusedAt", { when: ago(modelKey.refusedAt) }), tone: "text-warn" }
      : modelKey.ok === false
        ? { text: t("keyCheckFailed"), tone: "text-warn" }
        : { text: t("keySet", { last4: modelKey.last4 ?? "" }), tone: "font-mono text-foreground" };
  return (
    <li
      className="group flex min-h-10 items-center justify-between gap-4 text-sm"
      data-provider={modelKey.provider}
    >
      <span>{modelKey.label}</span>
      <span className="flex items-center gap-2">
        <span
          className={state.tone}
          title={
            modelKey.refusedBecause ?? (modelKey.ok === false ? (modelKey.detail ?? "") : undefined)
          }
        >
          {state.text}
        </span>
        <Button variant="ghost" size="sm" onClick={onEdit}>
          {modelKey.set ? t("replaceKey") : t("addKey")}
        </Button>
        {modelKey.set ? (
          <IconButton
            aria-label={`${t("removeKey")} ${modelKey.label}`}
            className="shrink-0 hover:bg-transparent hover:text-destructive"
            onClick={onRemove}
          >
            <Trash2 />
          </IconButton>
        ) : null}
      </span>
    </li>
  );
}

function RemoveKeyModal({
  target,
  onCancel,
  onConfirm,
}: {
  target: KeyTarget | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("Settings");
  const tc = useTranslations("Common");
  const provider = target?.label ?? "";
  return (
    <MorphingModal viewId={target ? "model-key-remove" : null} onClose={onCancel}>
      <div className="text-left">
        <p className="font-semibold text-base">{t("removeKeyTitle", { provider })}</p>
        <p className="mt-2 text-muted-foreground text-sm">{t("removeKeyBody", { provider })}</p>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {tc("cancel")}
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            {t("removeKey")}
          </Button>
        </div>
      </div>
    </MorphingModal>
  );
}

export function DefaultModel() {
  const t = useTranslations("Settings");
  const queryClient = useQueryClient();
  const { currency } = usePreferCurrency();
  const settings = useQuery(assistantSettingsQuery()).data;
  const keys = useQuery(modelKeysQuery()).data;
  const anyKey = keys?.some((key) => key.set) ?? false;
  const models = useQuery({ ...modelListQuery(), enabled: anyKey });
  const choose = useMutation({
    mutationFn: async (ref: string) => {
      await syncAssistantSettings(queryClient, currency.code);
      return setDefaultModel({ data: { ref } });
    },
    onError: () => toast.error(t("defaultModelFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.key"),
  });
  const refresh = useMutation({ mutationFn: () => refreshModelList(queryClient) });
  if (!anyKey) return null;
  return (
    <SettingRow label={t("defaultModel")}>
      <span className="flex min-w-0 items-center gap-2">
        {settings && models.data ? (
          <ModelPicker
            groups={models.data}
            value={choose.isPending ? choose.variables : (settings.defaultModel ?? undefined)}
            onChange={(ref) => choose.mutate(ref)}
            placeholder={t("chooseModel")}
            ariaLabel={t("defaultModel")}
            disabled={choose.isPending}
            className="w-48 sm:w-64"
          />
        ) : (
          <Skeleton className="h-10 w-48 sm:w-64" />
        )}
        <IconButton
          aria-label={t("refreshModels")}
          disabled={refresh.isPending || models.isFetching}
          onClick={() => refresh.mutate()}
        >
          <RefreshCw />
        </IconButton>
      </span>
    </SettingRow>
  );
}

/** A cheaper model for condensing pages and tidying memory; unset, those run on the default. */
function ChoreModel() {
  const t = useTranslations("Settings");
  const queryClient = useQueryClient();
  const settings = useQuery(assistantSettingsQuery()).data;
  const keys = useQuery(modelKeysQuery()).data;
  const anyKey = keys?.some((key) => key.set) ?? false;
  const models = useQuery({ ...modelListQuery(), enabled: anyKey });
  const choose = useMutation({
    mutationFn: (ref: string | null) => setChoreModel({ data: { ref } }),
    onError: () => toast.error(t("choreModelFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.settings"),
  });
  if (!anyKey) return null;
  const current = choose.isPending ? choose.variables : settings?.choreModel;
  return (
    <div className="flex flex-col gap-1">
      <SettingRow label={t("choreModel")}>
        <span className="flex min-w-0 items-center gap-2">
          {settings && models.data ? (
            <ModelPicker
              groups={models.data}
              value={current ?? undefined}
              onChange={(ref) => choose.mutate(ref)}
              placeholder={t("choreModelNone")}
              ariaLabel={t("choreModel")}
              disabled={choose.isPending}
              className="w-48 sm:w-64"
            />
          ) : (
            <Skeleton className="h-10 w-48 sm:w-64" />
          )}
          <IconButton
            aria-label={t("choreModelClear")}
            disabled={choose.isPending || !current}
            onClick={() => choose.mutate(null)}
          >
            <X />
          </IconButton>
        </span>
      </SettingRow>
      <p className="text-muted-foreground text-xs">{t("choreModelHint")}</p>
    </div>
  );
}

function Locale() {
  const t = useTranslations("Settings");
  const queryClient = useQueryClient();
  const settings = useQuery(assistantSettingsQuery()).data;
  const device = deviceTimeZone();
  const adopt = useMutation({
    mutationFn: (timeZone: string) => setTimeZone({ data: { timeZone } }),
    onError: () => toast.error(t("assistantStateFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.settings"),
  });
  if (!settings)
    return (
      <SettingRow label={t("timeZone")}>
        <Skeleton className="h-5 w-32" />
      </SettingRow>
    );
  // Until the browser sent its zone, the zone it would send is what the assistant is about to use.
  const zone = settings.timeZoneSet ? settings.timeZone : (device ?? settings.timeZone);
  return (
    <>
      <SettingRow label={t("timeZone")}>
        <span className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">{zone}</span>
          {device && settings.timeZoneSet && device !== settings.timeZone ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={adopt.isPending}
              onClick={() => adopt.mutate(device)}
            >
              {t("useZone", { zone: device })}
            </Button>
          ) : null}
        </span>
      </SettingRow>
      <SettingRow label={t("reportsIn")}>
        <span className="text-muted-foreground text-sm">{settings.currency}</span>
      </SettingRow>
    </>
  );
}
