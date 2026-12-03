import { Button, Input, MorphingModal, toast } from "@folio/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import type { AssistantStatus } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import { resetAssistant, setAssistantName, stopAssistant } from "@/lib/server/assistant";
import { SettingRow } from "./setting-row";

/** Where the assistant's whole file downloads from; a plain link, so the browser saves it. */
const EXPORT_PATH = "/api/assistant-export";

/** What the owner calls it: saved on blur or Enter, empty clears it. */
export function AssistantName({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Bot");
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (name: string) => setAssistantName({ data: { name } }),
    onSuccess: () => {
      setDraft(null);
      toast.success(t("name.saved"));
      return invalidateFor(queryClient, "assistant.reset");
    },
    onError: () => toast.error(t("name.failed")),
  });
  const value = draft ?? status.name ?? "";
  const commit = () => {
    if (draft === null || draft.trim() === (status.name ?? "")) return setDraft(null);
    save.mutate(draft);
  };
  return (
    <div className="flex flex-col gap-1">
      <SettingRow label={t("name.label")}>
        <Input
          value={value}
          placeholder={t("name.placeholder")}
          aria-label={t("name.label")}
          maxLength={40}
          disabled={save.isPending}
          onChange={setDraft}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
          className="w-40 sm:w-56"
        />
      </SettingRow>
      <p className="text-muted-foreground text-xs">{t("name.hint")}</p>
    </div>
  );
}

/** What it is doing now, and the one move that ends it; pausing is the card's header action. */
export function AssistantRightNow({ status }: { status: AssistantStatus }) {
  const t = useTranslations("Bot");
  const queryClient = useQueryClient();
  const stop = useMutation({
    mutationFn: () => stopAssistant(),
    onError: () => toast.error(t("stopFailed")),
    onSettled: () => invalidateFor(queryClient, "assistant.state"),
  });
  if (status.state !== "active" && status.state !== "paused") return null;
  return (
    <div className="flex flex-col gap-1" data-slot="assistant-right-now">
      <SettingRow label={t("control.label")}>
        <span className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">
            {status.working ? t("control.working") : t("control.idle")}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={!status.working || stop.isPending}
            onClick={() => stop.mutate()}
          >
            {t("stop")}
          </Button>
        </span>
      </SettingRow>
      <p className="text-muted-foreground text-xs">{t("control.stopHint")}</p>
      <p className="text-muted-foreground text-xs">{t("control.pauseHint")}</p>
    </div>
  );
}

export function AssistantExport() {
  const t = useTranslations("Bot");
  return (
    <div className="flex flex-col gap-1">
      <SettingRow label={t("export.label")}>
        <a
          href={EXPORT_PATH}
          download
          className="rounded-full px-3 py-2 text-sm underline-offset-4 hover:underline"
        >
          {t("export.button")}
        </a>
      </SettingRow>
      <p className="text-muted-foreground text-xs">{t("export.hint")}</p>
    </div>
  );
}

/** Forgets everything it kept, once the owner typed the word: a click alone is too easy here. */
export function AssistantReset() {
  const t = useTranslations("Bot");
  const tc = useTranslations("Common");
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const word = t("reset.word");
  const close = () => {
    setOpen(false);
    setTyped("");
  };
  const reset = useMutation({
    mutationFn: () => resetAssistant({ data: { confirm: true } }),
    onSuccess: () => {
      close();
      toast.success(t("reset.done"));
    },
    onError: () => toast.error(t("reset.failed")),
    onSettled: () => invalidateFor(queryClient, "assistant.reset"),
  });
  const confirmed = typed.trim().toLowerCase() === word.toLowerCase();
  return (
    <>
      <SettingRow label={t("reset.label")}>
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)} data-slot="reset-open">
          {t("reset.button")}
        </Button>
      </SettingRow>
      <MorphingModal viewId={open ? "assistant-reset" : null} onClose={close}>
        <form
          className="text-left"
          onSubmit={(event) => {
            event.preventDefault();
            if (confirmed && !reset.isPending) reset.mutate();
          }}
        >
          <p className="font-semibold text-base">{t("reset.title")}</p>
          <p className="mt-2 text-muted-foreground text-sm">{t("reset.body")}</p>
          <Input
            className="mt-4"
            label={t("reset.typeToConfirm", { word })}
            value={typed}
            autoComplete="off"
            onChange={setTyped}
          />
          <div className="mt-6 flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>
              {tc("cancel")}
            </Button>
            <Button type="submit" variant="destructive" disabled={!confirmed || reset.isPending}>
              {t("reset.confirm")}
            </Button>
          </div>
        </form>
      </MorphingModal>
    </>
  );
}
