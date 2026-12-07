import type { CSSProperties } from "react";

// Liquid Glass only reads as glass over something: soft blobs of the chart palette fill the
// viewport beside the sidebar, and `data-glisse-backdrop` lets Glisse bend them in every browser, not only Chromium.
const BLOBS: CSSProperties = {
  backgroundImage: [
    "radial-gradient(40% 32% at 18% 10%, color-mix(in oklab, var(--chart-1) 55%, transparent), transparent)",
    "radial-gradient(36% 30% at 86% 6%, color-mix(in oklab, var(--chart-2) 60%, transparent), transparent)",
    "radial-gradient(44% 34% at 70% 46%, color-mix(in oklab, var(--chart-4) 45%, transparent), transparent)",
    "radial-gradient(40% 30% at 10% 70%, color-mix(in oklab, var(--chart-3) 45%, transparent), transparent)",
    "radial-gradient(40% 30% at 90% 92%, color-mix(in oklab, var(--chart-1) 40%, transparent), transparent)",
  ].join(","),
};

export function HomeBackdrop() {
  return (
    <div
      aria-hidden
      data-glisse-backdrop=""
      className="pointer-events-none fixed inset-0 lg:left-59"
      style={BLOBS}
    />
  );
}
