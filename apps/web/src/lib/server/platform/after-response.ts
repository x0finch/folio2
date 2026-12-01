import { getLogger } from "@logtape/logtape";

const log = getLogger(["folio", "web", "after-response"]);

const pending = new Set<Promise<void>>();

/** Runs `work` detached from the response that started it; a failure is logged, never thrown. */
export const afterResponse = (work: Promise<unknown>): void => {
  const tracked: Promise<void> = work
    .then(
      () => {},
      (err: unknown) => {
        log.error("after-response work failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      },
    )
    .finally(() => pending.delete(tracked));
  pending.add(tracked);
};

/** Resolves when everything started so far has settled; shutdown waits on it before closing the database. */
export const afterResponseSettled = async (): Promise<void> => {
  await Promise.all(pending);
};
