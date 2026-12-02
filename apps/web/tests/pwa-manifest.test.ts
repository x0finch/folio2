import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appCssLoaderScript, PWA_LINKS, SPLASH_STYLE } from "@/routes/-root/pwa-head";
import { SPLASH_LOGO_SIZE, type SplashInput, splashPhase } from "@/routes/-root/splash-lifecycle";

// Only the manifest shape and head tags are cheap to automate; installability, safe areas and the
// update flow are checked with Lighthouse and real devices.

const manifest = JSON.parse(
  readFileSync(new URL("../public/manifest.json", import.meta.url), "utf-8"),
) as Record<string, unknown>;

describe("PWA manifest", () => {
  it("has the required installability fields", () => {
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(typeof manifest.theme_color).toBe("string");
    expect(typeof manifest.background_color).toBe("string");
  });

  it("icons include 192, 512 (any) and one maskable", () => {
    const icons = manifest.icons as { sizes: string; purpose?: string }[];
    expect(icons.some((i) => i.sizes === "192x192")).toBe(true);
    expect(icons.some((i) => i.sizes === "512x512")).toBe(true);
    expect(icons.some((i) => i.purpose === "maskable")).toBe(true);
  });
});

// No blank first paint: splash critical CSS is inlined in head; the app stylesheet is non-blocking.
describe("Cold-start splash head mechanism", () => {
  it("SPLASH_STYLE is self-contained critical CSS: overlay + breathing + logo size + exit + fallback", () => {
    expect(SPLASH_STYLE).toContain("#app-splash");
    expect(SPLASH_STYLE).toContain("@keyframes folio-breathe");
    // Logo size comes from the shared constant, not hardcoded.
    expect(SPLASH_STYLE).toContain(`${SPLASH_LOGO_SIZE}px`);
    // Exit release and the reduced-motion fallback are both present.
    expect(SPLASH_STYLE).toContain('[data-exit="true"]');
    expect(SPLASH_STYLE).toContain("prefers-reduced-motion");
  });

  it("app stylesheet is injected by script (not render-blocking), not a blocking <link> in head", () => {
    const script = appCssLoaderScript("/assets/app-abc12345.css");
    // A script-injected link does not block first paint; it must be a stylesheet link with an href.
    expect(script).toContain("createElement('link')");
    expect(script).toContain("stylesheet");
    expect(script).toContain("/assets/app-abc12345.css");
  });

  it("PWA_LINKS no longer carries the app stylesheet as a blocking stylesheet", () => {
    expect(PWA_LINKS.every((l) => l.rel !== "stylesheet")).toBe(true);
  });
});

const base: SplashInput = {
  hydrated: false,
  routerIdle: false,
  minElapsed: false,
  maxElapsed: false,
  updating: false,
};

describe("splashPhase", () => {
  it("SSR first frame / not hydrated: preparing", () => {
    expect(splashPhase(base)).toBe("preparing");
    expect(splashPhase({ ...base, routerIdle: true, minElapsed: true })).toBe("preparing");
  });

  it("hydrated, router not settled: loading", () => {
    expect(splashPhase({ ...base, hydrated: true })).toBe("loading");
    expect(splashPhase({ ...base, hydrated: true, routerIdle: true })).toBe("loading");
    expect(splashPhase({ ...base, hydrated: true, minElapsed: true })).toBe("loading");
  });

  it("hydrated + router idle + minimum visible time elapsed: release", () => {
    expect(splashPhase({ ...base, hydrated: true, routerIdle: true, minElapsed: true })).toBe(
      "exit",
    );
  });

  it("hard timeout fallback: release (even if the router has not settled)", () => {
    expect(splashPhase({ ...base, hydrated: true, maxElapsed: true })).toBe("exit");
  });

  it("updating takes unconditional priority: updating (overrides everything)", () => {
    expect(splashPhase({ ...base, updating: true })).toBe("updating");
    expect(
      splashPhase({
        hydrated: true,
        routerIdle: true,
        minElapsed: true,
        maxElapsed: true,
        updating: true,
      }),
    ).toBe("updating");
  });
});
