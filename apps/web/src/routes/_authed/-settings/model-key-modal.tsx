import { Button, Input, MorphingModal } from "@folio/ui";
import { useState } from "react";
import { useTranslations } from "use-intl";

export interface KeyTarget {
  readonly provider: string;
  readonly label: string;
}

/**
 * A new key for one provider. The field starts empty every time: a stored key never leaves the
 * server, so there is nothing to show back. `error` is the provider's refusal, as the server read it.
 */
export function ModelKeyModal({
  target,
  saving,
  error,
  onSave,
  onClose,
}: {
  target: KeyTarget | null;
  saving: boolean;
  error: string | null;
  onSave: (key: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("Settings");
  const tc = useTranslations("Common");
  return (
    <MorphingModal viewId={target ? `model-key-${target.provider}` : null} onClose={onClose}>
      {target ? (
        <KeyForm
          // A fresh form per opening, so a half-typed key never survives a close.
          key={target.provider}
          title={t("keyTitle", { provider: target.label })}
          fieldLabel={t("keyField")}
          saveLabel={saving ? t("checkingKey") : t("saveKey")}
          cancelLabel={tc("cancel")}
          saving={saving}
          error={error}
          onSave={onSave}
          onCancel={onClose}
        />
      ) : null}
    </MorphingModal>
  );
}

const KEY_MIN_CHARS = 8;

function KeyForm({
  title,
  fieldLabel,
  saveLabel,
  cancelLabel,
  saving,
  error,
  onSave,
  onCancel,
}: {
  title: string;
  fieldLabel: string;
  saveLabel: string;
  cancelLabel: string;
  saving: boolean;
  error: string | null;
  onSave: (key: string) => void;
  onCancel: () => void;
}) {
  const [key, setKey] = useState("");
  const ready = key.trim().length >= KEY_MIN_CHARS && !saving;
  return (
    <form
      className="flex flex-col gap-6 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) onSave(key.trim());
      }}
    >
      <p className="font-semibold text-base">{title}</p>
      <Input
        type="password"
        label={fieldLabel}
        autoComplete="off"
        spellCheck={false}
        value={key}
        onChange={setKey}
        error={error ?? undefined}
        reserveErrorLine
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button type="submit" disabled={!ready}>
          {saveLabel}
        </Button>
      </div>
    </form>
  );
}
