import { Button, Input, MorphingModal, Skeleton, toast } from "@folio/ui";
import { Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { IconButton } from "@/components/icon-button";
import { useRelativeSyncedAt } from "@/lib/hooks/use-relative-synced-at";
import { settingsKeys } from "@/lib/queries/keys";
import { type AccessTokenItem, accessTokensQuery } from "@/lib/queries/settings";
import { createAccessToken, revokeAccessToken } from "@/lib/server/access";
import { SettingsSection } from "./settings-section";

/** Mirrors the server's limit, so the add button goes away instead of failing. */
const MAX_TOKENS = 5;
const MCP_PATH = "/api/mcp";

type Dialog =
  | { readonly kind: "add" }
  | { readonly kind: "made"; readonly token: string }
  | { readonly kind: "revoke"; readonly token: AccessTokenItem };

/** Tokens that let another AI app read the portfolio over MCP: make, see, revoke. */
export function AccessCard() {
  const t = useTranslations("Settings.access");
  const queryClient = useQueryClient();
  const tokens = useQuery(accessTokensQuery()).data;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: settingsKeys.accessTokens() });
  const close = () => {
    setDialog(null);
    return refresh();
  };
  const address = `${window.location.origin}${MCP_PATH}`;

  return (
    <SettingsSection title={t("title")}>
      <p className="text-muted-foreground text-sm">{t("intro")}</p>
      <p className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="text-muted-foreground">{t("address")}</span>
        <span className="flex items-center gap-2">
          <code className="break-all font-mono text-xs" data-slot="mcp-address">
            {address}
          </code>
          <CopyButton text={address} />
        </span>
      </p>
      {tokens == null ? (
        <Skeleton className="h-16 w-full" />
      ) : (
        <>
          {tokens.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t("empty")}</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {tokens.map((token) => (
                <TokenRow
                  key={token.id}
                  token={token}
                  onRevoke={() => setDialog({ kind: "revoke", token })}
                />
              ))}
            </ul>
          )}
          {tokens.length < MAX_TOKENS ? (
            <div>
              <Button variant="outline" size="sm" onClick={() => setDialog({ kind: "add" })}>
                {t("add")}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <MorphingModal viewId={dialog ? `access-${dialog.kind}` : null} onClose={close}>
        {dialog?.kind === "add" ? (
          <AddTokenForm onCancel={close} onMade={(token) => setDialog({ kind: "made", token })} />
        ) : dialog?.kind === "made" ? (
          <MadeToken token={dialog.token} onDone={close} />
        ) : dialog?.kind === "revoke" ? (
          <RevokeConfirm token={dialog.token} onDone={close} />
        ) : null}
      </MorphingModal>
    </SettingsSection>
  );
}

function CopyButton({ text }: { text: string }) {
  const t = useTranslations("Settings.access");
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => setCopied(true),
          () => toast.error(t("failed")),
        )
      }
    >
      {copied ? t("copied") : t("copy")}
    </Button>
  );
}

function TokenRow({ token, onRevoke }: { token: AccessTokenItem; onRevoke: () => void }) {
  const t = useTranslations("Settings.access");
  const ago = useRelativeSyncedAt();
  const details = [
    t("token", { last4: token.last4 }),
    token.lastUsedAt === null ? t("unused") : t("used", { when: ago(token.lastUsedAt) }),
  ];
  return (
    <li className="flex items-center justify-between gap-2 text-sm" data-access-token={token.name}>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="truncate font-medium">{token.name}</span>
        <span className="text-muted-foreground text-xs">{details.join(" · ")}</span>
      </span>
      <IconButton
        aria-label={t("revoke", { name: token.name })}
        className="shrink-0 hover:bg-transparent hover:text-destructive"
        onClick={onRevoke}
      >
        <Trash2 />
      </IconButton>
    </li>
  );
}

function AddTokenForm({
  onCancel,
  onMade,
}: {
  onCancel: () => void;
  onMade: (token: string) => void;
}) {
  const t = useTranslations("Settings.access");
  const tc = useTranslations("Common");
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => createAccessToken({ data: { name: name.trim() } }),
    onMutate: () => setProblem(null),
    onSuccess: ({ token }) => onMade(token),
    onError: (error) =>
      setProblem(error instanceof Error && error.message !== "" ? error.message : t("failed")),
  });
  const ready = name.trim() !== "" && !create.isPending;
  return (
    <form
      className="flex flex-col gap-6 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) create.mutate();
      }}
    >
      <p className="font-semibold text-base">{t("addTitle")}</p>
      <p className="text-muted-foreground text-sm">{t("addHelp")}</p>
      <Input
        label={t("name")}
        autoComplete="off"
        spellCheck={false}
        value={name}
        onChange={setName}
        error={problem ?? undefined}
        reserveErrorLine
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          {tc("cancel")}
        </Button>
        <Button type="submit" disabled={!ready}>
          {t("create")}
        </Button>
      </div>
    </form>
  );
}

function MadeToken({ token, onDone }: { token: string; onDone: () => void }) {
  const t = useTranslations("Settings.access");
  return (
    <div className="flex flex-col gap-6 text-left">
      <p className="font-semibold text-base">{t("madeTitle")}</p>
      <p className="text-muted-foreground text-sm">{t("madeBody")}</p>
      <code className="break-all rounded-lg bg-muted p-4 font-mono text-xs" data-slot="new-token">
        {token}
      </code>
      <div className="flex justify-end gap-2">
        <CopyButton text={token} />
        <Button onClick={onDone}>{t("done")}</Button>
      </div>
    </div>
  );
}

function RevokeConfirm({ token, onDone }: { token: AccessTokenItem; onDone: () => void }) {
  const t = useTranslations("Settings.access");
  const tc = useTranslations("Common");
  const revoke = useMutation({
    mutationFn: () => revokeAccessToken({ data: { id: token.id } }),
    onError: () => toast.error(t("failed")),
    onSettled: onDone,
  });
  return (
    <div className="text-left">
      <p className="font-semibold text-base">{t("revokeTitle", { name: token.name })}</p>
      <p className="mt-2 text-muted-foreground text-sm">{t("revokeBody")}</p>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="outline" onClick={onDone}>
          {tc("cancel")}
        </Button>
        <Button variant="destructive" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
          {t("revokeConfirm")}
        </Button>
      </div>
    </div>
  );
}
