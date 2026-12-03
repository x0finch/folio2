import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { createRouter as createTanStackRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { isSignedOut } from "./lib/core/signed-out";
import { RETRY, shouldRetry } from "./lib/queries/constants";
import { forgetQueryCache, PERSIST_MAX_AGE_MS } from "./lib/queries/persist";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  // A signed-out answer means the session is gone (signed out elsewhere, expired): nothing on this
  // tab can load again, so it forgets the cached data and goes to sign-in, once.
  let leaving = false;
  const leaveIfSignedOut = (error: unknown) => {
    if (!isSignedOut(error) || leaving) return;
    leaving = true;
    // Going to sign-in matters more than a clean cache: a failed forget still leaves.
    void forgetQueryCache(queryClient)
      .catch(() => undefined)
      .then(() => router.navigate({ to: "/login" }))
      .finally(() => {
        leaving = false;
      });
  };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        retryDelay: RETRY.delay,
        // Queries are persisted to IndexedDB, but only what's still in memory gets written: the
        // default 5-min gcTime would drop unmounted queries before they reach disk.
        gcTime: PERSIST_MAX_AGE_MS,
      },
    },
    // react-query only sets isError and swallows the real message (e.g. a database "column does not exist").
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (isSignedOut(error)) return leaveIfSignedOut(error);
        console.error(`[query ${JSON.stringify(query.queryKey)}] failed:`, error);
      },
    }),
    mutationCache: new MutationCache({ onError: leaveIfSignedOut }),
  });
  const router = createTanStackRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
  });

  setupRouterSsrQueryIntegration({ router, queryClient });

  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
