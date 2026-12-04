import { Badge, Button, Input, MorphingModal, Skeleton, Switch, toast } from "@folio/ui";
import { Trash2 } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { IconButton } from "@/components/icon-button";
import { type McpServerItem, mcpServersQuery } from "@/lib/queries/assistant";
import { invalidateFor } from "@/lib/queries/refresh";
import {
  addMcpServer,
  checkMcpServer,
  removeMcpServer,
  setMcpServerEnabled,
} from "@/lib/server/assistant";
import { SettingsSection } from "./settings-section";

/** Mirrors the server's limit, so the add button goes away instead of failing. */
const MAX_SERVERS = 5;

type Dialog = { readonly kind: "add" } | { readonly kind: "remove"; readonly name: string };

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error && error.message !== "" ? error.message : fallback;

/** The owner's remote MCP servers: add, test, enable, remove. */
export function McpCard() {
  const t = useTranslations("Settings.mcp");
  const queryClient = useQueryClient();
  const servers = useQuery(mcpServersQuery()).data;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const refresh = () => invalidateFor(queryClient, "assistant.mcp");
  const close = () => {
    setDialog(null);
    return refresh();
  };

  const test = useMutation({
    mutationFn: (name: string) => checkMcpServer({ data: { name } }),
    onSuccess: (server) =>
      server.checkError === null
        ? toast.success(t("testOk", { count: server.tools.length }))
        : toast.error(t("testFailed", { detail: server.checkError })),
    onError: (error) => toast.error(messageOf(error, t("failed"))),
    onSettled: refresh,
  });
  const enable = useMutation({
    mutationFn: (data: { name: string; enabled: boolean }) => setMcpServerEnabled({ data }),
    onError: (error) => toast.error(messageOf(error, t("failed"))),
    onSettled: refresh,
  });

  return (
    <SettingsSection title={t("title")}>
      <p className="text-muted-foreground text-sm">{t("intro")}</p>
      {servers == null ? (
        <Skeleton className="h-16 w-full" />
      ) : (
        <>
          {servers.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t("empty")}</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {servers.map((server) => (
                <McpServerRow
                  key={server.name}
                  server={server}
                  busy={test.isPending || enable.isPending}
                  onTest={() => test.mutate(server.name)}
                  onEnabled={(enabled) => enable.mutate({ name: server.name, enabled })}
                  onRemove={() => setDialog({ kind: "remove", name: server.name })}
                />
              ))}
            </ul>
          )}
          {servers.length < MAX_SERVERS ? (
            <div>
              <Button variant="outline" size="sm" onClick={() => setDialog({ kind: "add" })}>
                {t("add")}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <MorphingModal viewId={dialog ? `mcp-${dialog.kind}` : null} onClose={close}>
        {dialog?.kind === "add" ? (
          <AddServerForm onCancel={close} onAdded={close} />
        ) : dialog?.kind === "remove" ? (
          <RemoveConfirm name={dialog.name} onDone={close} />
        ) : null}
      </MorphingModal>
    </SettingsSection>
  );
}

function McpServerRow({
  server,
  busy,
  onTest,
  onEnabled,
  onRemove,
}: {
  server: McpServerItem;
  busy: boolean;
  onTest: () => void;
  onEnabled: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const t = useTranslations("Settings.mcp");
  const readable = server.checkError === null && server.tools.length > 0;
  const details = [
    server.url,
    server.tokenLast4 ? t("token", { last4: server.tokenLast4 }) : null,
    server.checkError === null ? t("tools", { count: server.tools.length }) : null,
  ].filter((part): part is string => part !== null);
  return (
    <li className="flex flex-col gap-2 text-sm" data-mcp={server.name}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <span className="font-medium font-mono">{server.name}</span>
          <Badge status={server.enabled ? "success" : "neutral"} size="sm" showIcon={false}>
            {server.enabled ? t("on") : t("off")}
          </Badge>
        </span>
        <span className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onTest}>
            {t("test")}
          </Button>
          <Switch
            checked={server.enabled}
            disabled={busy || (!server.enabled && !readable)}
            onCheckedChange={onEnabled}
            ariaLabel={t("enable", { name: server.name })}
          />
          <IconButton
            aria-label={t("remove", { name: server.name })}
            className="shrink-0 hover:bg-transparent hover:text-destructive"
            onClick={onRemove}
          >
            <Trash2 />
          </IconButton>
        </span>
      </div>
      <p className="break-all text-muted-foreground text-xs">{details.join(" · ")}</p>
      {server.checkError !== null ? (
        <p className="text-warn text-xs">{t("testFailed", { detail: server.checkError })}</p>
      ) : server.tools.length > 0 ? (
        <ul className="flex flex-wrap gap-1" data-slot="mcp-tools">
          {server.tools.map((tool) => (
            <li key={tool.name} title={tool.description}>
              <Badge status="neutral" size="sm" showIcon={false}>
                {tool.name}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function AddServerForm({ onCancel, onAdded }: { onCancel: () => void; onAdded: () => void }) {
  const t = useTranslations("Settings.mcp");
  const tc = useTranslations("Common");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: () =>
      addMcpServer({
        data: {
          name: name.trim(),
          url: url.trim(),
          ...(token.trim() !== "" && { token: token.trim() }),
        },
      }),
    onMutate: () => setProblem(null),
    onSuccess: (server) => {
      if (server.checkError === null) toast.success(t("added", { count: server.tools.length }));
      else toast.error(t("testFailed", { detail: server.checkError }));
      onAdded();
    },
    onError: (error) => setProblem(messageOf(error, t("failed"))),
  });
  const ready = name.trim() !== "" && url.trim() !== "" && !add.isPending;
  return (
    <form
      className="flex flex-col gap-6 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) add.mutate();
      }}
    >
      <p className="font-semibold text-base">{t("addTitle")}</p>
      <p className="text-muted-foreground text-sm">{t("addHelp")}</p>
      <p className="text-muted-foreground text-xs">{t("addDetail")}</p>
      <Input
        label={t("name")}
        autoComplete="off"
        spellCheck={false}
        value={name}
        onChange={setName}
      />
      <Input
        type="url"
        label={t("url")}
        autoComplete="off"
        spellCheck={false}
        value={url}
        onChange={setUrl}
        error={problem ?? undefined}
        reserveErrorLine
      />
      <Input
        type="password"
        label={t("tokenLabel")}
        autoComplete="off"
        spellCheck={false}
        value={token}
        onChange={setToken}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          {tc("cancel")}
        </Button>
        <Button type="submit" disabled={!ready}>
          {add.isPending ? t("checking") : t("addSave")}
        </Button>
      </div>
    </form>
  );
}

function RemoveConfirm({ name, onDone }: { name: string; onDone: () => void }) {
  const t = useTranslations("Settings.mcp");
  const tc = useTranslations("Common");
  const remove = useMutation({
    mutationFn: () => removeMcpServer({ data: { name } }),
    onError: () => toast.error(t("failed")),
    onSettled: onDone,
  });
  return (
    <div className="text-left">
      <p className="font-semibold text-base">{t("removeTitle", { name })}</p>
      <p className="mt-2 text-muted-foreground text-sm">{t("removeBody")}</p>
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="outline" onClick={onDone}>
          {tc("cancel")}
        </Button>
        <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
          {t("removeConfirm")}
        </Button>
      </div>
    </div>
  );
}
