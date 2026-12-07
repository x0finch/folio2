import { cn, Dock, DockItem, SharedLayoutBg, Skeleton } from "@folio/ui";
import { Settings, Sparkle, TrendUp, Wallet, Widget } from "@folio/ui/icons";
import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { DEFAULT_PAGE, isPageSlug, type PageKey } from "@/routes/_authed/-page-keys";
import { OverviewSkeleton } from "@/routes/_authed/-page-skeletons";
import { Logo } from "./logo";
import { PageHeader } from "./page-header";

// iOS Safari only applies `:active` when a touch listener is attached; module-level for a stable identity.
const NOOP = () => {};

const NAVS = [
  { key: "overview", page: undefined, icon: Widget },
  { key: "accounts", page: "accounts", icon: Wallet },
  { key: "insights", page: "insights", icon: TrendUp },
  { key: "assistant", page: "assistant", icon: Sparkle },
  { key: "settings", page: "settings", icon: Settings },
] as const;

// The portfolio selector sits only on pages that show one portfolio.
const PORTFOLIO_PAGES: ReadonlySet<PageKey> = new Set(["overview", "accounts", "insights"]);

// Layout boxes shared with AppShellSkeleton so the page doesn't jump when data arrives.
const SHELL_ROOT = "min-h-svh lg:flex";
// A floating panel inset from the window's edges; the column beside it keeps the same 236px.
const SHELL_ASIDE =
  "hidden w-55 flex-col overflow-y-auto rounded-3xl border border-border bg-card/70 px-3.5 pt-5 pb-4 shadow-sm backdrop-blur-xl lg:fixed lg:inset-y-4 lg:left-4 lg:z-20 lg:flex";
const SHELL_BRAND_ROW = "flex items-center gap-2 px-2.5 pb-5";
const SHELL_INNER_COL = "flex min-w-0 flex-1 flex-col lg:pl-59";
const SHELL_SIDEBAR_FOOTER = "mt-auto flex items-center gap-2 border-border border-t pt-3";
// Two faint orbs of the ink colour behind everything: the glass bends what is behind it, and a
// flat page gives it nothing.
const AMBIENT = {
  backgroundImage: [
    "radial-gradient(520px circle at 32% -4%, color-mix(in oklab, var(--foreground) 7%, transparent), transparent 70%)",
    "radial-gradient(460px circle at 92% 52%, color-mix(in oklab, var(--foreground) 5%, transparent), transparent 70%)",
  ].join(","),
};

function Ambient() {
  return <div aria-hidden className="pointer-events-none fixed inset-0" style={AMBIENT} />;
}

const SHELL_TOPBAR =
  "sticky top-0 z-30 flex items-center gap-3 border-border border-b bg-background/80 px-4 pt-[calc(0.75rem_+_env(safe-area-inset-top))] pb-3 backdrop-blur-xl lg:hidden";
// Mobile content is always taller than the screen: iOS sizes the bottom inset by scrollability,
// so a short loading state then a long page would make the Dock jump ~60px.
const SHELL_MAIN =
  "relative mx-auto min-h-[calc(100svh_+_4rem)] w-full max-w-5xl flex-1 px-4 pt-6 pb-28 lg:min-h-0 lg:px-8 lg:pb-10";
const SHELL_DOCK_WRAP =
  "-translate-x-1/2 fixed bottom-[calc(1.25rem_+_env(safe-area-inset-bottom))] left-1/2 z-40 lg:hidden";

// Span version of the ui Skeleton: a <div> inside h1/p makes the browser restructure the
// server HTML and hydration fails.
function SkeletonText({ className }: { className?: string }) {
  return (
    <span
      data-slot="skeleton"
      className={cn("inline-block animate-pulse rounded-md bg-muted align-middle", className)}
    />
  );
}

function Brand() {
  return (
    <>
      <Logo className="size-4.5 shrink-0" />
      <span className="font-semibold text-base tracking-tight">folio</span>
    </>
  );
}

export function AppShell({
  userName,
  selector,
  toggles,
  onNavIntent,
  assistantName = null,
  children,
}: {
  userName: string;
  /** What the owner named their assistant: its nav entry and page title read it once set. */
  assistantName?: string | null;
  // Renders nothing with fewer than two portfolios.
  selector?: ReactNode;
  /** Hide balances and light / dark, beside the user and in the phone's top bar. */
  toggles?: ReactNode;
  // The shell only reports nav intent; the route layer does the prefetching, keeping
  // server-side queries out of this module so AppShellSkeleton stays dependency-free.
  onNavIntent?: (key: PageKey) => void;
  children: ReactNode;
}) {
  const t = useTranslations("Nav");
  const ts = useTranslations("Sidebar");
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const seg = pathname.split("/")[1] ?? "";
  const activeKey: PageKey = isPageSlug(seg) ? seg : DEFAULT_PAGE;
  const activeNav = NAVS.find((n) => n.key === activeKey) ?? NAVS[0];
  const navLabel = (key: PageKey) => (key === "assistant" && assistantName) || t(key);
  const pageTitle = navLabel(activeNav.key);
  const initial = userName.trim().charAt(0).toUpperCase() || "?";
  const portfolioSelector = PORTFOLIO_PAGES.has(activeNav.key) ? selector : null;

  return (
    <div className={SHELL_ROOT}>
      <Ambient />
      <aside className={SHELL_ASIDE}>
        <div className={SHELL_BRAND_ROW}>
          <Brand />
        </div>

        {portfolioSelector ? <div className="mb-4 px-0.5">{portfolioSelector}</div> : null}

        <nav>
          <SharedLayoutBg
            className="gap-1"
            inset={0}
            pillClassName="rounded-full border border-border bg-muted/60"
          >
            {NAVS.map(({ key, page, icon: Icon }) => (
              <Link
                key={key}
                to="/{-$page}"
                params={{ page }}
                onPointerDown={() => onNavIntent?.(key)}
                aria-current={key === activeKey ? "page" : undefined}
                className={cn(
                  "block rounded-full border px-3 py-2 font-medium text-sm transition-colors",
                  key === activeKey
                    ? "border-border bg-muted/60 text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {/* Flex must be on this inner span: SharedLayoutBg wraps children in a non-flex div. */}
                <span className="flex items-center gap-3 [&_svg]:size-4">
                  <Icon />
                  <span className="truncate">{navLabel(key)}</span>
                </span>
              </Link>
            ))}
          </SharedLayoutBg>
        </nav>

        <div className={SHELL_SIDEBAR_FOOTER}>
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-muted font-medium text-foreground text-xs">
            {initial}
          </div>
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate font-medium text-xs">{userName}</div>
            <div className="text-muted-foreground text-xs">{ts("selfHosted")}</div>
          </div>
          {toggles}
        </div>
      </aside>

      <div className={SHELL_INNER_COL}>
        {/* Top padding adds safe-area-inset-top so content clears the notch under viewport-fit=cover. */}
        <header className={SHELL_TOPBAR}>
          <Brand />
          <div className="ml-auto">{toggles}</div>
        </header>

        <main className={SHELL_MAIN}>
          {/* Overview opens on its figure, not a title; the row stays so the sync pill keeps its place.
              The selector sits in the sidebar on desktop and here on phones. */}
          <PageHeader
            title={activeKey === "overview" ? null : pageTitle}
            eyebrow={
              portfolioSelector ? <div className="lg:hidden">{portfolioSelector}</div> : null
            }
          />
          {children}
        </main>
      </div>

      <nav className={SHELL_DOCK_WRAP}>
        <Dock>
          {NAVS.map(({ key, page, icon: Icon }) => (
            <DockItem key={key} active={key === activeKey}>
              <Link
                to="/{-$page}"
                params={{ page }}
                aria-label={t(key)}
                // Required for `:active` on iOS Safari; removing it kills press feedback there.
                onTouchStart={NOOP}
                onPointerDown={() => onNavIntent?.(key)}
                className="group flex size-full items-center justify-center"
              >
                {/* Press feedback via CSS `:active`: motion's `whileTap` had no measurable effect
                    here. Scale the span, not the 44px Link hit area. motion-reduce keeps the
                    state change, only drops the transition. */}
                <span className="flex transition-[transform,opacity] duration-100 ease-out group-active:scale-[0.82] group-active:opacity-60 motion-reduce:transition-none">
                  <Icon />
                </span>
              </Link>
            </DockItem>
          ))}
        </Dock>
      </nav>
    </div>
  );
}

// The only thing the server renders, prerendered once and served to everyone. Zero props, hooks and
// queries: it must never contain user identity.
// Shares the SHELL_* boxes with AppShell so the swap doesn't shift layout.
export function AppShellSkeleton({ note }: { note?: ReactNode }) {
  return (
    <div className={SHELL_ROOT}>
      <aside className={SHELL_ASIDE}>
        <div className={SHELL_BRAND_ROW}>
          <Brand />
        </div>

        {/* Bar is h-5 = the 20px text-sm line box in the real nav rows, so each row
            lands at the same 36px total height (py-2 + 20px). */}
        <nav className="mt-4 flex flex-col gap-1">
          {NAVS.map(({ key, icon: Icon }) => (
            <div key={key} className="flex items-center gap-3 rounded-lg px-3 py-2">
              <Icon className="text-muted-foreground/40" />
              <Skeleton className="h-5 w-20" />
            </div>
          ))}
        </nav>

        <div className={SHELL_SIDEBAR_FOOTER}>
          <Skeleton className="size-7 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-16" />
          </div>
        </div>
      </aside>

      <div className={SHELL_INNER_COL}>
        <header className={SHELL_TOPBAR}>
          <Brand />
        </header>

        <main className={SHELL_MAIN}>
          {/* Every box below stands in for the real Overview at 390px (the landing page). Keep
              them in step: a box that drifts here is a jump the moment the browser takes over. */}
          <Skeleton className="absolute top-6 right-4 h-9 w-40 rounded-full lg:right-8" />
          {/* Render the REAL <PageHeader> (hook-free, provider-free — the shell's
              zero-provider constraint holds) with skeleton bars in its slots: the real
              h1/p supply the line boxes, so nothing is hand-transcribed to drift.
              inline-block matters: a block bar would collapse the h1's text line box. */}
          <PageHeader
            eyebrow={<SkeletonText className="h-6 w-20 rounded-full" />}
            title={<SkeletonText className="h-5 w-44" />}
          />
          {/* The same skeleton the Overview page uses, so the swap is pixel-stable. */}
          <OverviewSkeleton />
        </main>
      </div>

      {/* Text comes from the caller: the skeleton must render without an i18n provider. */}
      {note ? (
        <p className="-translate-x-1/2 pointer-events-none fixed bottom-28 left-1/2 z-30 whitespace-nowrap text-muted-foreground text-sm lg:bottom-8">
          {note}
        </p>
      ) : null}

      <nav className={SHELL_DOCK_WRAP}>
        <Dock>
          {NAVS.map(({ key, icon: Icon }) => (
            <DockItem key={key}>
              <span className="flex size-full items-center justify-center">
                <Icon className="text-muted-foreground/40" />
              </span>
            </DockItem>
          ))}
        </Dock>
      </nav>
    </div>
  );
}
