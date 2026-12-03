import {
  AnimatedBadge,
  Button,
  cn,
  Input,
  MorphingModal,
  SharedLayoutBg,
  type SwipeableListClassNames,
  type SwipeableListItem,
  toast,
  useMediaQuery,
} from "@folio/ui";
import { Check, Pin, Plus, Trash2, X } from "@folio/ui/icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { NAME_MAX_LENGTH } from "@/lib/core/names";
import { useErrorText } from "@/lib/hooks/use-error-text";
import { type PortfolioSummary, usePortfolio } from "@/lib/hooks/use-portfolio";
import { useSubmitMutation } from "@/lib/hooks/use-submit-mutation";
import { portfolioDeletePlanQuery } from "@/lib/queries/portfolio";
import { invalidateFor } from "@/lib/queries/refresh";
import {
  createPortfolio,
  deletePortfolio,
  moveAccountToPortfolio,
  renamePortfolio,
  setDefaultPortfolio,
} from "@/lib/server/portfolios";
import { EditableName } from "./editable-name";
import { IconButton } from "./icon-button";
import { Portal } from "./portal";
import { SwipeRows } from "./swipe-rows";

const swipeClasses: SwipeableListClassNames = {
  root: "gap-0",
  item: "rounded-xl bg-background",
  surface:
    "flex min-h-12 items-center rounded-xl border-0 bg-background px-3 py-2 shadow-none transition-colors hover:bg-muted",
  action: "[&>span]:group-hover:bg-muted!",
};

// view.id is both the MorphingModal morph key and the content route.
type View = { id: "list" } | { id: "create" } | { id: "delete"; portfolio: PortfolioSummary };

// Orchestrates state and page routing: "manage" (picker menu) shows <ManageList>, "move" (account
// drawer) shows <MoveList>; create/delete are second-level pages morphed in via viewId.
export function PortfolioPickerModal({
  mode,
  accountId,
  currentPortfolioId,
  open,
  onClose,
}: {
  mode: "manage" | "move";
  accountId?: string; // move mode: the account being moved
  /** Move mode: the portfolio the account currently belongs to (drives the green check). */
  currentPortfolioId?: string;
  open: boolean;
  onClose: () => void;
}) {
  const isDesktop = useMediaQuery("(min-width: 640px)");
  const [view, setView] = useState<View>({ id: "list" });
  const backToList = () => setView({ id: "list" });

  return (
    <Portal>
      <MorphingModal
        viewId={open ? view.id : null}
        // Second-level pages go back to the list; the list closes the modal.
        onClose={view.id === "list" ? onClose : backToList}
        placement={isDesktop ? "center" : "bottom"}
        className="max-w-sm"
      >
        {!open ? null : view.id === "delete" ? (
          <DeletePage portfolio={view.portfolio} onDone={backToList} />
        ) : view.id === "create" ? (
          <CreatePage
            moveAccountId={mode === "move" ? accountId : undefined}
            onDone={backToList}
            onMoved={onClose}
          />
        ) : mode === "move" ? (
          <MoveList
            accountId={accountId}
            currentPortfolioId={currentPortfolioId}
            onClose={onClose}
            onCreate={() => setView({ id: "create" })}
          />
        ) : (
          <ManageList
            onClose={onClose}
            onDelete={(portfolio) => setView({ id: "delete", portfolio })}
          />
        )}
      </MorphingModal>
    </Portal>
  );
}

function PickerHeader({ title, onClose }: { title: string; onClose: () => void }) {
  const tc = useTranslations("Common");
  return (
    <div className="flex items-center justify-between gap-2">
      <h2 className="font-semibold text-lg">{title}</h2>
      <button
        type="button"
        aria-label={tc("close")}
        className="-mr-1 flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        onClick={onClose}
      >
        <X />
      </button>
    </div>
  );
}

function ManageList({
  onClose,
  onDelete,
}: {
  onClose: () => void;
  onDelete: (p: PortfolioSummary) => void;
}) {
  const t = useTranslations("Portfolio");
  const tc = useTranslations("Common");
  const queryClient = useQueryClient();
  const { portfolios } = usePortfolio();
  // Touch swipes a row to its actions; a mouse rarely drags, and a dragged row slides its name out of
  // view, so a fine pointer gets the actions as buttons on the row instead.
  const touch = useMediaQuery("(pointer: coarse)");
  const errorText = useErrorText();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Only the portfolio domain needs refreshing for rename / set-default.
  const invalidate = () => invalidateFor(queryClient, "portfolio.write");

  const renameMut = useSubmitMutation({
    mutationFn: (v: { portfolioId: string; name: string }) => renamePortfolio({ data: v }),
    onSuccess: async () => {
      setRenamingId(null);
      await invalidate();
    },
    onError: (error) => toast.error(errorText(error, t("manageFailed"))),
  });
  const defaultMut = useMutation({
    mutationFn: (portfolioId: string) => setDefaultPortfolio({ data: { portfolioId } }),
    onSuccess: invalidate,
    onError: () => toast.error(t("manageFailed")),
  });

  const items: SwipeableListItem[] = portfolios.map((p) => ({
    id: p.id,
    rightActions:
      p.isDefault || !touch
        ? []
        : [
            {
              id: "default",
              label: t("setDefault"),
              icon: <Pin />,
              tone: "primary",
              onClick: () => defaultMut.mutate(p.id),
            },
            {
              id: "delete",
              label: tc("delete"),
              icon: <Trash2 />,
              tone: "danger",
              onClick: () => onDelete(p),
            },
          ],
    content: (
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <div className="min-w-0 flex-1">
          <EditableName
            value={p.name}
            editing={renamingId === p.id}
            onEditingChange={(e) => setRenamingId(e ? p.id : null)}
            onSave={async (name) => {
              await renameMut.mutateAsync({ portfolioId: p.id, name });
            }}
            displayClassName="font-medium text-sm"
            tooltip={false}
          />
        </div>
        {p.isDefault && (
          <AnimatedBadge size="sm" showIcon={false} className="shrink-0">
            {t("defaultBadge")}
          </AnimatedBadge>
        )}
        {!p.isDefault && !touch && renamingId !== p.id && (
          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              size="sm"
              aria-label={`${t("setDefault")}: ${p.name}`}
              onClick={() => defaultMut.mutate(p.id)}
            >
              <Pin />
            </IconButton>
            <IconButton
              size="sm"
              aria-label={`${tc("delete")}: ${p.name}`}
              className="hover:text-destructive"
              onClick={() => onDelete(p)}
            >
              <Trash2 />
            </IconButton>
          </div>
        )}
      </div>
    ),
  }));

  return (
    <div className="flex flex-col gap-3">
      <PickerHeader title={t("manageTitle")} onClose={onClose} />
      <SwipeRows items={items} classNames={swipeClasses} />
    </div>
  );
}

function MoveList({
  accountId,
  currentPortfolioId,
  onClose,
  onCreate,
}: {
  accountId?: string;
  currentPortfolioId?: string;
  onClose: () => void;
  onCreate: () => void;
}) {
  const t = useTranslations("Portfolio");
  const queryClient = useQueryClient();
  const { portfolios } = usePortfolio();
  const [createHover, setCreateHover] = useState(false);
  const errorText = useErrorText();

  const assignMut = useSubmitMutation({
    mutationFn: (portfolioId: string) =>
      moveAccountToPortfolio({ data: { accountId: accountId ?? "", portfolioId } }),
    onSuccess: async () => {
      onClose();
      // Moving touches two portfolios' totals, trends and membership; the domain prefix covers it all.
      await invalidateFor(queryClient, "portfolio.write");
      toast.success(t("moved"));
    },
    onError: (error) => toast.error(errorText(error, t("moveFailed"))),
  });

  return (
    <div className="flex flex-col gap-3">
      <PickerHeader title={t("moveToTitle")} onClose={onClose} />

      {/* SharedLayoutBg hosts the hover pill; each button's content must be a single flex container
          (it wraps children in a non-flex z-10 div). */}
      <SharedLayoutBg className="gap-1" inset={0} pillClassName="rounded-xl bg-muted">
        {portfolios.map((p) => {
          const current = p.id === currentPortfolioId;
          // Not `disabled` for the current item: a disabled button doesn't dispatch mouseenter, so the
          // sliding pill couldn't reach it. Filter on click instead.
          return (
            <button
              key={p.id}
              type="button"
              aria-current={current}
              className={cn(
                // Block, not flex: as a flex item the wrapper SharedLayoutBg adds could not shrink
                // below a long name, so the name would run out of the dialog instead of truncating.
                "block w-full rounded-xl px-3 py-2 text-left text-sm transition-colors",
                current && "cursor-default",
              )}
              onClick={() => {
                if (current || assignMut.isPending) return;
                assignMut.mutate(p.id);
              }}
            >
              <span className="flex min-h-8 w-full min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                {current && <Check className="ml-auto shrink-0 text-pos" />}
              </span>
            </button>
          );
        })}
      </SharedLayoutBg>

      {/* Create entry: AnimatedBadge swaps its label on hover/focus. */}
      <button
        type="button"
        className="self-start rounded-full outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onMouseEnter={() => setCreateHover(true)}
        onMouseLeave={() => setCreateHover(false)}
        onFocus={() => setCreateHover(true)}
        onBlur={() => setCreateHover(false)}
        onClick={onCreate}
      >
        <AnimatedBadge size="sm" icon={<Plus />}>
          {createHover ? t("createBadgeHover") : t("createBadge")}
        </AnimatedBadge>
      </button>
    </div>
  );
}

// From "Move to…", the new portfolio is created with the account already in it (one server op).
function CreatePage({
  moveAccountId,
  onDone,
  onMoved,
}: {
  moveAccountId?: string;
  onDone: () => void;
  onMoved: () => void;
}) {
  const t = useTranslations("Portfolio");
  const tc = useTranslations("Common");
  const queryClient = useQueryClient();
  const [newName, setNewName] = useState("");
  const errorText = useErrorText();
  const trimmed = newName.trim();

  const createMut = useSubmitMutation({
    mutationFn: async (name: string): Promise<void> => {
      if (moveAccountId) {
        await moveAccountToPortfolio({ data: { accountId: moveAccountId, newName: name } });
      } else await createPortfolio({ data: { name } });
    },
    onSuccess: async () => {
      if (moveAccountId) {
        onMoved();
        toast.success(t("moved"));
      } else onDone();
      await invalidateFor(queryClient, "portfolio.write");
    },
    onError: (error) => toast.error(errorText(error, t("manageFailed"))),
  });

  return (
    <div className="flex flex-col gap-4">
      <h2 className="font-semibold text-lg">{t("createTitle")}</h2>
      <Input
        value={newName}
        onChange={(v) => setNewName(v)}
        placeholder={t("newPortfolioPlaceholder")}
        maxLength={NAME_MAX_LENGTH}
      />
      <div className="flex gap-2">
        <Button
          type="button"
          variant="ghost"
          className="flex-1"
          onClick={onDone}
          disabled={createMut.isPending}
        >
          {tc("cancel")}
        </Button>
        <Button
          type="button"
          className="flex-1"
          onClick={() => createMut.mutate(trimmed)}
          disabled={!trimmed || createMut.isPending}
        >
          {createMut.isPending ? tc("verifying") : tc("create")}
        </Button>
      </div>
    </div>
  );
}

function DeletePage({ portfolio, onDone }: { portfolio: PortfolioSummary; onDone: () => void }) {
  const t = useTranslations("Portfolio");
  const tc = useTranslations("Common");
  const queryClient = useQueryClient();
  const { selectedId, defaultId, select } = usePortfolio();
  // Accounts the default already holds are not moved silently: the user picks what becomes of them.
  const plan = useQuery(portfolioDeletePlanQuery(portfolio.id));
  const twins = plan.data?.twins ?? [];

  const deleteMut = useSubmitMutation({
    mutationFn: (twinsChoice?: "archive" | "delete") =>
      deletePortfolio({ data: { portfolioId: portfolio.id, twins: twinsChoice } }),
    onSuccess: async () => {
      onDone();
      // The page was showing it: move to the default, which also drops it from the URL.
      if (portfolio.id === selectedId) select(defaultId);

      toast.success(t("deleted"));
      // Deleting returns its accounts to the default portfolio, so refresh the whole domain. Its own
      // queries (this page's delete plan among them) would ask the server for a gone id: left out, then dropped.
      const own = (key: readonly unknown[]) => key.includes(portfolio.id);
      await invalidateFor(queryClient, "portfolio.write", own);
      queryClient.removeQueries({ predicate: (q) => own(q.queryKey) });
    },
    onError: () => toast.error(t("manageFailed")),
  });
  const busy = deleteMut.isPending || plan.isPending;
  const grow = twins.length > 0 ? "w-full" : "flex-1";

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="font-semibold text-lg">{t("deleteTitle")}</h2>
        <p className="mt-1 text-muted-foreground text-sm">
          {t("deleteConfirm", { name: portfolio.name })}
        </p>
        {twins.length > 0 && (
          <p role="alert" className="mt-2 text-sm text-warn">
            {t("deleteTwins", {
              count: twins.length,
              defaultName: plan.data?.defaultName ?? "",
              names: twins.map((tw) => t("deleteTwinName", tw)).join(", "),
            })}
          </p>
        )}
      </div>
      {/* Three choices do not fit one row of this narrow modal: they stack. */}
      <div className={cn("flex gap-2", twins.length > 0 && "flex-col-reverse")}>
        <Button
          type="button"
          variant="ghost"
          className={grow}
          onClick={onDone}
          disabled={deleteMut.isPending}
        >
          {tc("cancel")}
        </Button>
        {twins.length > 0 ? (
          <>
            <Button
              type="button"
              variant="outline"
              className={grow}
              onClick={() => deleteMut.mutate("archive")}
              disabled={busy}
            >
              {t("deleteTwinsArchive")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className={grow}
              onClick={() => deleteMut.mutate("delete")}
              disabled={busy}
            >
              {t("deleteTwinsDelete")}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="destructive"
            className={grow}
            onClick={() => deleteMut.mutate(undefined)}
            disabled={busy}
          >
            {deleteMut.isPending ? tc("verifying") : tc("delete")}
          </Button>
        )}
      </div>
    </div>
  );
}
