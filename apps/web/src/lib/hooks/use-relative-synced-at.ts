"use client";

import { useSyncExternalStore } from "react";
import { useFormatter, useNow, useTranslations } from "use-intl";

// The provider's `now` is frozen at page load, so fresh snapshots would render as "in 2 minutes".
// One clock for every label on screen: with a clock per label, the sync pill and the account row
// read the same snapshot against different "now"s ("14 seconds ago" beside "21 seconds ago").
// A label that mounts restarts the shared clock, so all of them move together. The clock ticks
// once a minute, so nothing under a minute is counted in seconds: such a count would stand still
// for a minute. A snapshot can land between ticks, so a future time reads as just now too.
const TICK_MS = 60_000;

let sharedNow: number | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

const tick = () => {
  sharedNow = Date.now();
  for (const listener of listeners) listener();
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  tick();
  if (timer) clearInterval(timer);
  timer = setInterval(tick, TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || !timer) return;
    clearInterval(timer);
    timer = null;
    sharedNow = null;
  };
}

const readNow = () => sharedNow;
const noClockOnServer = () => null;

export function useRelativeSyncedAt(): (timestampMs: number) => string {
  const format = useFormatter();
  const t = useTranslations("Sync");
  // Only the SSR/hydration fallback; the live clock is above.
  const providerNow = useNow();
  const clientNow = useSyncExternalStore(subscribe, readNow, noClockOnServer);
  const now = clientNow ?? providerNow.getTime();
  return (timestampMs) =>
    now - timestampMs < TICK_MS
      ? t("justNow")
      : format.relativeTime(new Date(timestampMs), new Date(now));
}
