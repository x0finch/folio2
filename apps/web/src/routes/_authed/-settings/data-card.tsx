import { Button, buttonVariants, MorphingModal } from "@folio/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { invalidateFor } from "@/lib/queries/refresh";
import { dataStatsQuery } from "@/lib/queries/settings";
import type { ImportResult } from "@/lib/server/io/import-data";
import { SettingsSection } from "./settings-section";

export function DataCard() {
  const queryClient = useQueryClient();
  const t = useTranslations("Settings");
  const ta = useTranslations("Accounts");
  const tc = useTranslations("Common");
  const inputRef = useRef<HTMLInputElement>(null);
  const statsQuery = useQuery(dataStatsQuery());
  // Importing into a non-empty library merges, so confirm first; unknown stats count as non-empty.
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  // A big file takes a while on the server; saying how many records it holds says what the wait is.
  const [records, setRecords] = useState<number | null>(null);

  function clearInput() {
    if (inputRef.current) inputRef.current.value = "";
  }

  const importMutation = useMutation({
    mutationFn: importData,
    // A failed import changed nothing, so only a success refreshes.
    onSuccess: () => {
      invalidateFor(queryClient, "settings.data");
    },
    onSettled: clearInput,
  });

  // The merge question is only worth asking about a file the import would accept.
  const checkMutation = useMutation({
    mutationFn: checkFile,
    onSuccess: (_, file) => setPendingFile(file),
    onError: clearInput,
  });

  function onImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setRecords(null);
    void file.text().then((text) => setRecords(countRecords(text)));
    importMutation.reset();
    if (statsQuery.data?.hasData === false) {
      importMutation.mutate(file);
      return;
    }
    checkMutation.mutate(file);
  }

  function confirmImport() {
    const file = pendingFile;
    setPendingFile(null);
    checkMutation.reset();
    if (file) importMutation.mutate(file);
  }

  function cancelImport() {
    setPendingFile(null);
    checkMutation.reset();
    clearInput();
  }

  const busy = importMutation.isPending || checkMutation.isPending;
  const error = importMutation.error ?? checkMutation.error;

  return (
    <SettingsSection
      title={t("data")}
      action={
        <div className="flex items-center gap-2">
          <a href="/api/export" download className={buttonVariants({ variant: "outline" })}>
            {t("exportData")}
          </a>
          <input
            ref={inputRef}
            type="file"
            accept=".ndjson,application/x-ndjson,application/json"
            className="hidden"
            disabled={busy}
            onChange={onImportFile}
          />
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
          >
            {busy ? tc("verifying") : ta("importBtn")}
          </Button>
        </div>
      }
    >
      {busy && records != null && (
        <p className="text-muted-foreground text-sm">
          {t(importMutation.isPending ? "importRunning" : "importChecking", { count: records })}
        </p>
      )}
      {importMutation.isSuccess && <ImportOutcome result={importMutation.data} />}
      {error && <p className="text-sm text-destructive">{error.message}</p>}
      <MorphingModal viewId={pendingFile ? "import-merge" : null} onClose={cancelImport}>
        <div className="text-left">
          <p className="font-semibold text-base">{t("importMergeTitle")}</p>
          <p className="mt-2 text-muted-foreground text-sm">{t("importMergeBody")}</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="outline" onClick={cancelImport}>
              {tc("cancel")}
            </Button>
            <Button onClick={confirmImport}>{t("importMergeConfirm")}</Button>
          </div>
        </div>
      </MorphingModal>
    </SettingsSection>
  );
}

// Memberships aren't listed: they only land with the accounts they belong to.
const LISTED = [
  "accounts",
  "snapshots",
  "activities",
  "portfolios",
  "tags",
  "accountTags",
  "tabPins",
  "tokens",
  "settings",
] as const satisfies readonly (keyof ImportResult["imported"])[];

const sum = (counts: Readonly<Record<string, number>>) =>
  Object.values(counts).reduce((a, b) => a + b, 0);

function ImportOutcome({ result }: { result: ImportResult }) {
  const t = useTranslations("Settings");
  const format = useFormatter();
  const items = (count: (key: (typeof LISTED)[number]) => number) =>
    format.list(
      LISTED.filter((key) => count(key) > 0).map((key) =>
        t(`importItems.${key}`, { count: count(key) }),
      ),
    );
  const added = items((key) => result.added[key]);
  const matched = items((key) => result.imported[key] - result.added[key]);
  const sentence =
    sum(result.imported) === 0
      ? t("importNothing")
      : sum(result.added) === 0
        ? t("importNothingNew")
        : matched
          ? t("importAddedSomeHere", { added, matched })
          : t("importAdded", { added });
  return (
    <p className="text-sm text-muted-foreground">
      {sentence}
      {result.unknown > 0 && ` ${t("importUnknownSkipped", { count: result.unknown })}`}
    </p>
  );
}

// One record per non-empty line of the NDJSON export.
const countRecords = (text: string): number =>
  text.split("\n").filter((line) => line.trim() !== "").length;

// A route, not a server fn: a server fn would need the file base64-encoded.
async function importData(file: File): Promise<ImportResult> {
  const res = await fetch("/api/import", { method: "POST", body: file });
  if (!res.ok) throw new Error(await res.text());
  return res.json() as Promise<ImportResult>;
}

async function checkFile(file: File): Promise<void> {
  const res = await fetch("/api/import?check", { method: "POST", body: file });
  if (!res.ok) throw new Error(await res.text());
}
