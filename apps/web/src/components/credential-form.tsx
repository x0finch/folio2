import { maskCredential } from "@folio/connectors-basic";
import { Button } from "@folio/ui";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { useFieldErrors } from "@/lib/hooks/use-field-errors";
import { useSubmitMutation } from "@/lib/hooks/use-submit-mutation";
import { replaceAccountCredentials } from "@/lib/server/accounts";
import type { InputSpec } from "@/lib/server/creds";
import { GenericFields } from "./account-fields";
import { incompleteSpecs } from "./incomplete-specs";

// Re-entry form for credentials. Completing an imported account, a semi field whose first/last
// characters don't match the exported hint is blocked until the user confirms (key rotation is
// legitimate); replacing working credentials saves in one step.
export function CredentialForm({
  accountId,
  specs,
  hint,
  missing,
  warnOnMismatch = false,
  onDone,
}: {
  accountId: string;
  specs: InputSpec[];
  hint?: Record<string, string>; // credsSafe: public as-is, semi masked
  missing?: readonly string[]; // required fields the account lacks
  warnOnMismatch?: boolean;
  onDone: () => void;
}) {
  const ta = useTranslations("Accounts");
  const tc = useTranslations("Common");
  const fields = incompleteSpecs(specs, missing);
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmMismatch, setConfirmMismatch] = useState(false);
  // One mutation-owned pending state: hand-rolled busy/error would double-submit and let a late
  // response overwrite an earlier error.
  const save = useSubmitMutation({
    mutationFn: () => replaceAccountCredentials({ data: { accountId, creds: values } }),
    onSuccess: onDone,
  });

  // Semi fields whose first/last characters don't match the hint; empty = consistent or no hint.
  function mismatchedSemiKeys(): string[] {
    if (!warnOnMismatch) return [];
    return fields
      .filter((s) => s.type === "semi" && hint?.[s.key] != null)
      .filter((s) => maskCredential(values[s.key] ?? "") !== String(hint?.[s.key]))
      .map((s) => s.key);
  }

  // Re-evaluate after any edit so a corrected value doesn't still demand confirmation.
  function updateValues(fn: (v: Record<string, string>) => Record<string, string>) {
    setValues(fn);
    setConfirmMismatch(false);
  }

  const fieldErrors = useFieldErrors();
  function onValid() {
    // Mismatch without confirmation: block and ask. Reset so a stale error doesn't sit next to the confirm prompt.
    if (mismatchedSemiKeys().length > 0 && !confirmMismatch) {
      save.reset();
      setConfirmMismatch(true);
      return;
    }
    save.mutate();
  }

  const errorText = useErrorText();
  const error = save.error == null ? null : errorText(save.error);

  return (
    <form {...fieldErrors.form(onValid)} className="flex flex-col gap-4">
      <GenericFields
        specs={fields}
        values={values}
        setValues={updateValues}
        idPrefix={`cred-${accountId}`}
        hint={hint}
        errorOf={fieldErrors.errorOf}
      />
      {confirmMismatch && <p className="text-destructive text-sm">{ta("credMismatch")}</p>}
      {error && <p className="text-destructive text-sm">{error}</p>}
      <Button type="submit" size="sm" disabled={save.isPending} className="self-end">
        {save.isPending ? tc("verifying") : confirmMismatch ? tc("saveAnyway") : tc("save")}
      </Button>
    </form>
  );
}
